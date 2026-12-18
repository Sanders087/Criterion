// A TERM is still a fully protected number. These rules select a label only
// after detection and union of spans. They never decide what may be sent.
const numberTypes = new Set(['TAX_ID', 'PHONE', 'SNILS', 'CARD', 'BANK_ACCOUNT', 'PASSPORT', 'IP_ADDRESS']);
export const isNumericDetection = (type: string) => numberTypes.has(type);

const personalCue = /(?<![\p{L}\d])(?:инн|снилс|паспорт(?!у изделия)|телефон|мобильн|реквизит|банковск|номер карт|на карт|сч[её]т|бик|ip|айпи|адрес|сервер|логин|пользовател)/iu;
export function requestsPersonalNumber(question: string) {
  return personalCue.test(question);
}

// Require the noun phrase immediately before the number. A generic "номер",
// "код" or "карта" is not sufficient. All lookups use bounded local context.
const labels: [RegExp, string][] = [
  [/(?<![\p{L}\d])артикул(?: (?:детали|изделия|товара|запчасти))?$/u, 'TERM_SKU'],
  [/(?<![\p{L}\d])код товара$/u, 'TERM_PRODUCT_CODE'],
  [/(?<![\p{L}\d])код маркировки(?: товара| изделия| продукции)?$/u, 'TERM_MARKING'],
  [/(?<![\p{L}\d])(?:заводской(?: серийный)?|серийный) номер (?:товара|изделия|оборудования|станка|запчасти|детали|(?:упаковочного )?автомата)(?: по паспорту изделия)?$/u, 'TERM_SERIAL'],
  [/(?<![\p{L}\d])(?:технологическ|техническ)(?:ая карта|ой карте|ой карты)$/u, 'TERM_TECH_SHEET'],
  [/(?<![\p{L}\d])номер чертежа$/u, 'TERM_DRAWING'],
  [/(?<![\p{L}\d])код макета$/u, 'TERM_LAYOUT_CODE'],
  [/(?<![\p{L}\d])(?:по описи|номер описи)$/u, 'TERM_INVENTORY'],
  [/(?<![\p{L}\d])сводка расч[её]тов$/u, 'TERM_STATEMENT_REF'],
  [/(?<![\p{L}\d])идентификатор складской заявки$/u, 'TERM_STOCK_ORDER'],
];

export function protectedNumberPurpose(text: string, start: number, end: number) {
  if (end - start > 32) return;
  const number = text.slice(start, end);
  const prefix = text.slice(Math.max(0, start - 144), start).toLowerCase().replace(/[ \t\u00a0]+/gu, ' ');
  const suffix = text.slice(end, end + 96).toLowerCase().replace(/[ \t\u00a0]+/gu, ' ');
  if (!/[ :№—–-]$/u.test(prefix) || !/^(?:$|[\s,;!?)]|\.(?![\p{L}\d]))/u.test(suffix)) return;
  const label = prefix.replace(/[ :№—–-]+$/u, '');
  if (personalCue.test(label.split(/[.!?;,\n]/u).at(-1)!) || personalCue.test(suffix.split(/[.!?;,\n]/u, 1)[0])) return;

  // Four dotted groups can be a network address. A drawing/plan and the
  // object being labelled must both be explicit, including in a pair.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(number)) {
    const object = /(?<![\p{L}\d])объект$/u.test(label) && /^ (?:находится |обозначен )?на плане(?!\p{L})/u.test(suffix);
    const plots = /(?<![\p{L}\d])участков(?: \d{1,3}(?:\.\d{1,3}){3} и)?$/u.test(label) &&
      /^(?: и \d{1,3}(?:\.\d{1,3}){3})? обозначены (?:в схеме|на плане)(?!\p{L})/u.test(suffix);
    if (object || plots) return 'TERM_PLAN_REF';
    return;
  }
  if (!/^\d(?:[ \t\u00a0‐‑–-]?\d){9,19}$/u.test(number)) return;
  if (/(?<![\p{L}\d])в базе$/u.test(label) && /^ строк(?:и|а)?(?!\p{L})/u.test(suffix)) return 'TERM_QUANTITY';
  if (/(?<![\p{L}\d])аванс$/u.test(label) && /^ (?:указан )?в условных единицах(?!\p{L})/u.test(suffix)) return 'TERM_ADVANCE';
  if (/(?<![\p{L}\d])(?:цена|стоимость) (?:[\p{L}-]+ )?(?:оборудования|товара|изделия)$/u.test(label) &&
      /^ (?:₽|руб(?:лей|ля|ль)?(?!\p{L}))/u.test(suffix)) return 'TERM_PRICE';
  return labels.find(([pattern]) => pattern.test(label))?.[1];
}
