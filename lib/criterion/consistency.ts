import type { Contract, Issue, Section } from './domain.ts';

// Warnings only. Never copy a clause, a name or an untrusted instruction into
// a hint for the second model pass, and never decide a missing term locally.
const words: Record<string, string> = {
  один:'1', одного:'1', два:'2', двух:'2', три:'3', трех:'3', четыре:'4', четырех:'4',
  пять:'5', пяти:'5', шесть:'6', шести:'6', семь:'7', семи:'7', восемь:'8', восьми:'8',
  девять:'9', девяти:'9', десять:'10', десяти:'10', двенадцать:'12', двенадцати:'12',
};
function normalize(text: string) {
  return text.toLowerCase().replace(/ё/g, 'е').replace(/[ \t\u00a0\u202f]+/g, ' ')
    .replace(/(\d)\s*\([а-я -]{2,45}\)/g, '$1')
    .replace(/(?<![а-я])[а-я]{2,14}(?= +(?:час|планов|рабоч|календарн))/g, word => words[word] ?? word);
}
type Clause = { id: string; text: string };
function clauses(text: string) {
  // A continuous paragraph can contain several independent deadlines.
  return normalize(text).split(/\n+|[;!?]|(?<!\d)\. +(?=[а-я])/u).map(line => line.trim()).filter(Boolean);
}
const hourPattern = /(?:(не менее|не более|не больше|не дольше|не позднее|в течение|до|от|минимум|максимум) )?(\d{1,4}) (?:час(?:а|ов)?|ч)(?![а-я])/gu;
const support = /(?:удаленн[а-я]* |дистанционн[а-я]* )(?:техническ[а-я]* )?поддержк[а-я]*/;
const visit = /планов[а-я]* выезд[а-я]*/;
const remote = /(?:начать|начала|начинает|провести|приступить к) (?:удаленн[а-я]* )?диагностик[а-я]*/;
const arrival = /(?:прибыт[а-я]*|приехать|приезжа[а-я]*)/;
const activities = [support, visit, remote, arrival];

function duration(text: string, activity: RegExp) {
  const match = activity.exec(text);
  if (!match) return;
  const left = match.index, right = left + match[0].length;
  // Match a duration to its nearest subject, not a second service on the same line.
  const values = [];
  for (const hours of text.matchAll(hourPattern)) {
    const end = hours.index + hours[0].length;
    const between = hours.index >= right ? text.slice(right, hours.index) : text.slice(end, left);
    if (between.length > 55 || activities.some(re => re.test(between)) ||
        /(?:кажд[а-я]* и |, а также |[,;] | и )/.test(between)) continue;
    if (activity === visit && hours.index < left && !/на (?:1 |каждый )?$/.test(between)) continue;
    if (activity === support && hours.index < left && /кажд[а-я]*/.test(between)) continue;
    const bound = !hours[1] ? '=' : /^(не менее|от|минимум)$/.test(hours[1]) ? '>=' : '<=';
    values.push({value: bound + hours[2], distance: between.length});
  }
  values.sort((a,b) => a.distance - b.distance);
  if (values.length > 1 && values[0].distance === values[1].distance) return;
  return values[0]?.value;
}

function amount(text: string) {
  const values = [...text.matchAll(/(?<!\d)(\d{1,3}(?: \d{3})+|\d+)(?:[,.](\d{1,2}))? *(?:руб(?:лей|ля|ль)?(?![а-я])|₽)/gu)];
  if (values.length !== 1) return;
  return values[0][1].replaceAll(' ','') + '.' + (values[0][2] ?? '').padEnd(2,'0');
}
function monthlyPrice(line: string) {
  if (/(?:в месяц|ежемесячн|за (?:1 )?месяц|месячн[а-я]* (?:цена|стоимость|плата))/.test(line)) return amount(line);
}
function advance(line: string) {
  if (!/аванс|предоплат/.test(line)) return;
  const shares = [...line.matchAll(/(?<![\d.,])(\d{1,3}(?:[.,]\d{1,2})?) *%/g)];
  if (shares.length === 1) return shares[0][1].replace(',', '.');
}
const extraVisit = /(?:дополнительн|внепланов)[а-я]* выезд/;
const deadline = /(?:в течение|не позднее|не поздней|в срок|за \d|через \d|до (?:начала|конца|подписания|оказания|\d)|в день |в момент |после получения счета)/;
const charge = /опла[тч]|расчет|перечисл|вноси|внесени|уплач/;
const excessPayment = (s:string) => extraVisit.test(s) && charge.test(s) && deadline.test(s);

// Do not treat five days to review an act as evidence for five days to pay.
function days(line: string, action: RegExp) {
  if (!action.test(line)) return;
  const spans = [...line.matchAll(/(?<!\d)(\d{1,4}) (рабоч[а-я]* |календарн[а-я]* )?(?:день|дня|дней)(?![а-я])/gu)];
  if (spans.length !== 1) return;
  const [, value, unit] = spans[0];
  return value + (unit?.startsWith('рабоч') ? ' business' : unit ? ' calendar' : ' unspecified');
}

function advanceDue(line: string) {
  const [part] = line.split(/(?:оста(?:ток|вш)|окончательн|второй платеж|остальн)/,1);
  return /аванс|предоплат/.test(part) && deadline.test(part);
}

// Do not borrow the customer's review deadline for the supplier's delivery of
// the act. Ambiguous clauses with several durations are left for manual review.
const sendAct = /(?:представ|предостав|направ|отправ|высл|переда)[а-я]* (?:заказчику |клиенту )?акт(?:а)?(?![а-я])|акт (?:направля|представля|переда|отправля)[а-я]*/;
function actDelivery(line:string) {
  // A signed copy sent back by the customer has a separate deadline.
  return sendAct.test(line) &&
    !/(?:^| )(?:заказчик|клиент)(?![а-я])|акт(?:а)? исполнителю|(?:подписанн[а-я]*|возврат[а-я]*) акт|направлени[а-я]* исполнителю/.test(line);
}
const uncertain = /\[|<…>|(?:^| )или |не согласован|не определен|не утвержден|не применя|не начисля|не установ|не предусмотр/;
const inputDocuments = /(?:предостав|переда|представ)[а-я]* [^.;]{0,80}(?:документаци[юи]|(?:исходн|необходим)[а-я]* документ[а-я]*)/;
function arrivalTrigger(line:string) {
  if (!arrival.test(line) || uncertain.test(line)) return;
  const after = line.slice(line.search(arrival));
  if (/(?:с (?:момента|даты|времени)|после) (?:предварительного )?согласования (?:такого )?выезда/.test(after)) return 'approval';
  if (/(?:с (?:момента|даты|времени)|после) (?:поступления|получения|регистрации) (?:такой |критической )?заявки/.test(after)) return 'request';
}
const daily = /за каждый (?:календарный |рабочий )?день|ежедневно/;
function penaltyKind(line:string) {
  if (!/(?:^| )пен(?:и|ю|я|ей)(?![а-я])|неустойк/.test(line)) return;
  const service = /(?:просрочк|срок)[а-я]* (?:выполнения работ|оказания услуг)/.test(line);
  const payment = /(?:просрочк|срок)[а-я]* (?:оплат|платеж|расчет)|несвоевременн[а-я]* оплат/.test(line);
  if (service !== payment) return service ? 'service' : 'payment';
}
function penaltyRate(line:string) {
  const values = [...line.matchAll(/(?<![\d.,])(\d{1,3}(?:[.,]\d{1,4})?) *%/g)];
  if (values.length === 1) return Number(values[0][1].replace(',','.'));
}

export function consistencyIssues(doc: Contract, sections: Section[] = doc.sections, change?: string): Issue[] {
  const result: Issue[] = [];
  const add = (code:string, sectionId:string, title:string, detail:string, severity:Issue['severity']='high') => {
    result.push({id:'meaning-'+code, sectionId, title, detail, severity});
  };
  const lines: Clause[] = sections.filter(s => !['parties','details'].includes(s.id))
    .flatMap(s => clauses(s.content).map(text => ({id:s.id,text})));
  // Later explicit user corrections supersede earlier messages. A model's
  // summary is a fallback, never evidence that a new term was agreed.
  const evidence = [change ?? '', ...doc.messages.filter(m=>m.role==='user').map(m=>m.text).reverse(), doc.context]
    .flatMap(text => clauses(text).reverse());
  const facts = [doc.facts.subject, doc.facts.price, doc.facts.payment, doc.facts.acceptance]
    .flatMap(value => clauses(value ?? ''));
  function compare(code:string, read:(s:string)=>string|undefined, title:string, detail:string) {
    let agreed: string | undefined;
    for (const line of [...evidence, ...facts]) {
      agreed = read(line);
      if (agreed !== undefined) break;
    }
    let first: { id:string; value:string } | undefined;
    for (const {id,text} of lines) {
      const value = read(text);
      if (value === undefined) continue;
      if (first && value !== first.value) {
        add(code, id, title, 'В тексте встречаются разные условия. ' + detail);
        return;
      }
      first = {id,value};
    }
    if (first && agreed !== undefined && first.value !== agreed)
      add(code, first.id, title, 'Формулировка отличается от исходных условий. ' + detail);
  }
  compare('monthly', monthlyPrice, 'Проверьте ежемесячную стоимость', 'Сверьте сумму за месяц во всех разделах.');
  compare('advance', advance, 'Проверьте размер аванса', 'Сверьте долю предоплаты и остаток платежа.');
  compare('balance-term', s=>days(s, /оставш[а-я]* част|остат[оа]к|окончательн[а-я]* расчет/),
    'Сверьте срок окончательного расчёта', 'Сопоставьте количество дней и способ их подсчёта после приёмки.');
  compare('repair-term', s=>days(s, /устран[а-я]*[^.;]{0,80}(?:недостат|замечан)|(?:недостат|замечан)[^.;]{0,80}устран/),
    'Уточните срок устранения замечаний', 'Сверьте число дней на исправление и укажите, рабочие они или календарные.');
  compare('acceptance-term', s=>days(s, /рассмотр[а-я]* акт|рассматрива[а-я]* акт|провер[а-я]* акт|срок рассмотрения акта/),
    'Сверьте срок проверки акта', 'Сопоставьте сроки проверки акта, не смешивая их со сроками исправления и оплаты.');
  const advanceTerm = lines.find(({text})=>advanceDue(text));
  if (advanceTerm && ![...evidence, ...clauses(doc.facts.payment ?? '')].some(advanceDue))
    add('advance-due', advanceTerm.id, 'Уточните срок внесения аванса',
      'В тексте указан срок предоплаты. Проверьте его отдельно от срока окончательного расчёта.', 'medium');
  if (doc.kind === 'services') {
    const source = [...evidence, ...(doc.mode === 'form' ? clauses(doc.facts.acceptance ?? '') : [])];
    function checkDue(action:RegExp, relevant:(text:string)=>boolean, code:string, title:string, detail:string) {
      const term = source.find(line=>relevant(line) && (uncertain.test(line) || days(line,action)));
      const agreed = term && !uncertain.test(term) ? days(term,action) : undefined;
      const clause = lines.find(({text})=>{
        if (uncertain.test(text) || !relevant(text)) return false;
        const actual = days(text,action);
        return actual !== undefined && actual !== agreed;
      });
      if (clause) add(code,clause.id,title,detail,'medium');
    }
    checkDue(sendAct,actDelivery,'act-delivery','Уточните срок передачи акта',
      'Подтвердите срок, в который исполнитель направляет акт. Срок проверки акта заказчиком согласуется отдельно.');
    checkDue(inputDocuments,s=>inputDocuments.test(s) && /подписан[а-я]* (?:настоящего )?договора/.test(s),
      'input-documents','Уточните срок передачи исходных документов',
      'Подтвердите срок передачи исходных документов после подписания договора. Он не следует из срока приёмки услуг.');
    const agreedTrigger = evidence.map(arrivalTrigger).find(Boolean);
    const trigger = lines.find(({text})=>arrivalTrigger(text) && arrivalTrigger(text)!==agreedTrigger);
    if (trigger) add('arrival-trigger',trigger.id,'С какого момента считать срок прибытия?',
      'Получение заявки и согласование выезда могут произойти в разное время. Уточните, какое событие запускает отсчёт.');
    compare('support', s=>duration(s,support), 'Расходятся часы удалённой поддержки',
      'Согласуйте количество часов и уточните, это точный объём, минимум или максимум.');
    compare('visit', s=>duration(s,visit), 'Проверьте длительность выезда',
      'Сверьте продолжительность одного планового выезда. Ограничение «до» задаёт верхнюю границу.');
    compare('visits', s=>/(\d{1,4}) планов[а-я]* выезд/.exec(s)?.[1], 'Проверьте число выездов',
      'Сверьте количество плановых выездов, включённых в стоимость.');
    compare('visit-price', s=>extraVisit.test(s) ? amount(s) : undefined, 'Проверьте цену дополнительного выезда',
      'Сверьте стоимость одного выезда сверх пакета.');
    compare('arrival', s=>duration(s,arrival)?.replace(/^<=/, '='), 'Проверьте время прибытия',
      'Срок прибытия на место и время начала диагностики могут различаться.');
    compare('response', s=>duration(s,remote)?.replace(/^<=/, '='), 'Проверьте время начала диагностики',
      'Сверьте срок начала диагностики отдельно от выезда специалиста.');
    const extra = lines.find(({text})=>excessPayment(text));
    if (extra && ![...evidence, ...clauses(doc.facts.payment ?? '')].some(excessPayment))
      add('extra-due', extra.id, 'Уточните оплату дополнительных выездов',
        'Отдельный срок оплаты выезда не подтверждён в исходных условиях. Уточните, действует ли общий порядок расчётов.', 'medium');
  }

  // Inspect the standard signature block independently of the preamble.
  // A full-document name match alone misses omissions in this section.
  const details = sections.find(s=>s.id==='details' && s.title.trim().toUpperCase()==='РЕКВИЗИТЫ И ПОДПИСИ СТОРОН');
  if (details && doc.mode==='ai' && !doc.materialsSnapshot?.template?.trim()) {
    const {partyA,partyB} = doc.facts;
    if (partyA?.trim() && partyB?.trim()) {
      const both = partyA===partyB ? details.content.indexOf(partyA)!==details.content.lastIndexOf(partyA)
        : details.content.includes(partyA) && details.content.includes(partyB);
      const signed = (details.content.match(/(?:^|[\s(])подпись(?=\s|[:)/_]|$)/giu) ?? []).length;
      if (!both || signed < 2)
        add('details', details.id, 'Проверьте реквизиты и подписи обеих сторон',
          'В разделе должны быть указаны обе стороны и предусмотрено место для каждой подписи. Проверьте, кому принадлежат реквизиты.');
    }
  }

  const parties = sections.find(s=>s.id==='parties');
  const signature = evidence.find(s=>/от своего имени|подписыва[а-я]* (?:будем )?лично|по доверенности|через представител/.test(s));
  if (parties && signature && /от своего имени|лично/.test(signature) &&
      /в лице\s*<|действующ[а-я]* на основании\s*<|представител[а-я]*\s*:\s*</.test(normalize(parties.content)))
    add('signature', parties.id, 'Уточните, кто подписывает договор',
      'Указано личное подписание, а в преамбуле остались поля представителя и его полномочий.');

  const acceptance = lines.some(({text})=>/счита[а-я]* принят|призна[а-я]* принят/.test(text) &&
    /отсутств|не (?:представ|направ|поступ)|без (?:замечан|возражен)|молчани|истечени/.test(text));
  const balance = lines.find(({text})=>charge.test(text) && /подписани[яеюи] (?:сторонами )?акта/.test(text));
  if (acceptance && balance && !lines.some(({text})=>/акт[^.;]{0,80}(?:счита|призна)[а-я]* подписан/.test(text) ||
      (charge.test(text) && /истечени[а-я]* срока|при отсутствии возражений|при молчаливой приемке|если акт не подписан/.test(text))))
    add('silent-acceptance', balance.id, 'Когда платить при приёмке без ответа?',
      'Услуги могут считаться принятыми без ответа, а оплата привязана к подписи под актом. Уточните, с какой даты считать срок оплаты без подписи.');

  const template = lines.find(({text})=>/\[иные (?:права|обязанности)[^\]]{0,110}императивн/.test(text));
  if (template) add('template', template.id, 'Осталась подсказка шаблона',
    'Проверьте незаполненные указания об иных правах или обязанностях. Замените их согласованным текстом или удалите.', 'medium');
  // A blank rate does not make an explicit daily charge undecided.
  const explicitPeriod = (text:string) => daily.test(text) &&
    !uncertain.test(text.replace(/(?:в размере |ставк[аи] )<…>\s*%?/g, ''));
  const liability = [...evidence, ...(doc.mode === 'form' ? clauses(doc.facts.liability ?? '') : [])];
  for (const kind of ['service','payment'] as const) {
    const terms = lines.filter(({text})=>penaltyKind(text)===kind);
    if (!terms.length) continue;
    const source = liability.filter(line=>penaltyKind(line)===kind);
    const agreed = source.find(line=>uncertain.test(line) || penaltyRate(line)!==undefined);
    const rate = agreed && !uncertain.test(agreed) ? penaltyRate(agreed) : undefined;
    const unconfirmed = terms.find(({text})=>!uncertain.test(text) && penaltyRate(text)!==undefined && penaltyRate(text)!==rate);
    const period = !source.some(explicitPeriod)
      ? terms.find(({text})=>explicitPeriod(text)) : undefined;
    const finding = unconfirmed ?? period;
    if (!finding) continue;
    const reason = kind==='service' ? 'за просрочку исполнения' : 'за просрочку оплаты';
    const what = unconfirmed ? (period ? 'ставку и ежедневное начисление' : 'ставку') : 'ежедневное начисление';
    add(kind==='service' ? 'penalty' : 'payment-penalty', finding.id,
      'Сверьте неустойку ' + reason, 'Подтвердите ' + what + ' неустойки ' + reason +
      '. Согласование санкций за другое нарушение не определяет это условие.', 'medium');
  }
  return result;
}

export function checkedIssues(doc: Contract, sections: Section[], model: Issue[], change?:string) {
  const local = consistencyIssues(doc,sections,change);
  // Model output cannot dismiss a local finding or retain it after correction.
  return [...model.filter(issue=>!issue.id.startsWith('meaning-') &&
    !local.some(check=>check.title===issue.title && check.sectionId===issue.sectionId)), ...local];
}
