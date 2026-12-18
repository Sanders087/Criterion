import { PrivacyError } from '../criterion/privacy.ts';

// Independent of the Python match list. Examine the actual two messages after
// both layers of JSON escaping, including keys and every copy of a value.
const token = /\[\[CRITERION_PII_[a-f0-9]{32}_[A-Z0-9_]+_\d+\]\]/g;
const patterns = [
  /@[\p{L}\d_.-]|\S@|\[at\]|\(at\)|[\[(]собака[\])]|%40/iu,
  /(?:https?:\/\/|www\.)[^\s<>]{3,}/i,
  /(?:\+[\s(]*\d|[78][ (.-]+\d{3}[ )-])(?:[\s().-]{0,4}\d){6,}/,
  /(?:^|[^\d])\d{10,}(?!\d)/,
  /\d{4}(?:[ -]?\d{4}){3}|\d{3}[-. ]\d{3}[-. ]\d{3}[ -]\d{2}/,
  /(?:^|\D)\d{2}[\s-]?\d{2}(?:[\s/-]{1,6}|[\s,;:-]*(?:№|no?|номер)[\s:#-]*)\d{3}[ -]?\d{3}(?!\d)/i,
  /(?:паспорт[а-яё]*|серия|номер паспорта|код подразделения|снилс|инн|бик|телефон[а-яё]*|карта|сч[её]т)[^\d§.!?\n]{0,32}\d[\d\s-]{2,}/iu,
  /(?:дата рождения|дата выдачи|родил(?:ся|ась)|выдан[ао]?)[^\d§.!?\n]{0,32}\d{1,4}[ /.-]\d/iu,
  /(?:vin|шасси)[\s:№-]*[a-z0-9]{17}|\d{2}:\d{2}:\d{5,9}:\d+/i,
  /(?:^|[^а-яё])(?:[а-яё-]{2,40}\s{1,4}){2}[а-яё-]{2,32}(?:ович|евич|овна|евна|ична)(?:у|а|ем|ой|е|и)?(?=$|[^а-яё])/iu,
  /(?:^|[^\p{L}])[А-ЯЁ][а-яё-]{2,32}\s+[А-ЯЁ]\.\s*[А-ЯЁ]\./u,
  /(?:§[\s,./:-]{0,6}(?:(?:№|no?|номер)[\s:#-]{0,5})?\d{3}[ -]?\d{3}|[0-9]{4,}[\s.-]{0,3}§)(?!\d)/i,
  /(?:паспорт[а-яё]*|серия)[^\d.!?\n]{0,48}\d{2}[\s-]?\d{2}(?!\d)/iu,
];

function reject(): never {
  throw new PrivacyError('PII_RESIDUAL_DETECTED', 'egress_validation');
}

function scan(value: string) {
  let text = value.replace(token, '§');
  // Decode nested escapes without URL navigation or unbounded expansion.
  for (let pass = 0; pass < 2; pass++) {
    text = text.replace(/(?:%[0-9a-f]{2})+/gi, part => {
      try { return decodeURIComponent(part); } catch { return reject(); }
    }).replace(/\\u([\da-f]{4})/gi, (_,hex) => String.fromCharCode(parseInt(hex,16)));
  }
  text = text.normalize('NFKC').replace(/\p{Cf}/gu,'').replace(/[‐‑‒–—―−]/g,'-');
  // A product document can have an issue date. Remove only the fixed noun
  // phrase from the cue scan. All digits still pass the independent checks.
  const cues = text.replace(/(?<![\p{L}\d])(?:паспорт\s+(?:оборудования|изделия|станка|холодильника|прибора|агрегата)|журнал\s+контроля)(?:\s*(?:№|No)\s*(\d{1,6}))?\s+(?:выдан|от)\s+(?=\d{1,4}[./-]\d)/giu, ' $1 ')
    .replace(/(?<![\p{L}\d])серия(?=\s+выпуска\s+(?:подшипников|изделий|деталей|оборудования|продукции)\s+\d{4}(?!\d))/giu, '. ');
  if (/%[0-9a-f]{2}/i.test(text) || patterns.some(re => re.test(cues))) reject();
  return text;
}

function inspect(value: unknown): void {
  if (typeof value === 'string') scan(value);
  else if (Array.isArray(value)) value.forEach(inspect);
  else if (value && typeof value === 'object') {
    for (const [key,item] of Object.entries(value)) {
      scan(key);
      inspect(item);
    }
  }
}

// Only a standalone date can answer a handover question. The preceding
// private date must already have been replaced by a single scoped token.
type Turn = {role:string; text:string};
const personalDate = /дат[ау]\s+(?:рождения|выдачи)/iu;
const maskedDate = /^\s*\[\[CRITERION_PII_[a-f0-9]{32}_(?:CONTEXT|BIRTH_DATE|ISSUE_DATE)_\d+\]\][.]?\s*$/;
const handover = /^\s*\??\s*(?:(?:с\s+)?какого\s+(?:числа|дня)|когда)\s+(?:переда[её]тся\s+(?:помещение|квартира|имущество|товар|объект)|начинается\s+(?:аренда|на[её]м)|(?:состоится\s+)?передача\s+(?:ключей|помещения|товара))\s*\?\s*$/iu;
const calendarDate = /^(?:(?:0[1-9]|[12]\d|3[01])[./](?:0[1-9]|1[0-2])[./]\d{4}|\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\.?$/;
function isHandoverDate(messages: Turn[], i: number, text: string) {
  return i >= 3 && messages[i].role === 'user' && calendarDate.test(text) &&
    messages[i-1].role === 'assistant' && handover.test(messages[i-1].text) &&
    messages[i-2].role === 'user' && maskedDate.test(messages[i-2].text) &&
    messages[i-3].role === 'assistant' && personalDate.test(messages[i-3].text);
}

export function checkSerializedRequest(body: string) {
  if (body.length > 3_000_000) reject();
  const {messages} = JSON.parse(body);
  if (messages.length !== 2 || messages[0].role !== 'system' || messages[1].role !== 'user') reject();
  scan(messages[0].content);
  const data = JSON.parse(messages[1].content);
  inspect(data);
  let pending = 0;
  const turns = data.messages ?? [];
  for (const [i, message] of turns.entries()) {
    const text = scan(message.text).trim();
    if (personalDate.test(text) || /(?:паспорт|серия|снилс|телефон|карта|номер свидетельства)/i.test(text)) pending = 4;
    if (pending && /^(?:(?:номер|дальше|продолжение|серия|от|дата)\s*)?[\s:№-]*[+(\d][\d \t()./-]{2,30}[.!]?$/i.test(text)
        && !isHandoverDate(turns,i,text)) reject();
    if (pending && message.role === 'user') pending--;
  }
}
