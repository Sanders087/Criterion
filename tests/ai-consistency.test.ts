import assert from 'node:assert/strict';
import test from 'node:test';
import { checkedIssues, consistencyIssues } from '../lib/criterion/consistency.ts';
import { makeContract, EMPTY_MATERIALS, type Section } from '../lib/criterion/domain.ts';
import { generate, reviewAI } from '../lib/criterion/ai.ts';

const section = (id:string, content:string): Section => ({id,title:id,content});
function example(source:string, ...sections:Section[]) {
  const d=makeContract('services','ai');
  d.messages.push({role:'user',text:source,at:'',id:'fixture'});
  d.sections=sections;
  return d;
}
const codes=(d:ReturnType<typeof example>,change?:string) =>
  consistencyIssues(d,d.sections,change).map(i=>i.id);

test('A fixed allowance is neither a maximum nor a minimum, including in separate sections', () => {
  const doc=example('В пакет входит 8 часов удалённой поддержки.',
    section('subject','1.3. До 8 (восьми) часов удалённой поддержки в месяц.'),
    section('dutiesA','Исполнитель обеспечивает не менее 8 часов удаленной поддержки.'));
  const before=structuredClone(doc);
  const items=consistencyIssues(doc);
  assert.deepEqual(items.map(i=>[i.id,i.sectionId,i.severity]),[['meaning-support','dutiesA','high']]);
  assert.deepEqual(doc,before);
  doc.sections=[section('subject','Включено 8 (восемь) часов удалённой поддержки в месяц.')];
  assert.deepEqual(codes(doc),[]);
  assert.deepEqual(codes(doc,'Измените объём на 12 часов удалённой поддержки.'),['meaning-support']);
});

test('Latest user correction wins over the summary without changing unrelated terms', () => {
  const doc=example('Включены 2 плановых выезда в месяц продолжительностью до 3 часов каждый и 8 часов удалённой поддержки.',
    section('subject','Два (2) плановых выезда в месяц по 3 (три) часа каждый и восемь часов удалённой поддержки.'));
  doc.facts.subject='По 3 часа каждый выезд.';
  assert.deepEqual(codes(doc),['meaning-visit']);
  doc.sections[0].content='3 плановых выезда в месяц длительностью не более 3 часов каждый и 8 часов удалённой поддержки.';
  assert.deepEqual(codes(doc),['meaning-visits']);
  assert.deepEqual(codes(doc,'Теперь 3 плановых выезда в месяц.'),[]);
  doc.messages.push({role:'user',text:'Правка: 3 плановых выезда в месяц.',at:'',id:'revision'});
  assert.deepEqual(codes(doc),[]);
});

test('Monthly fee, down payment and extra visit rate have separate meanings', () => {
  const doc=example('Цена 48 000 рублей в месяц. 50% аванс, остаток в течение 5 рабочих дней после подписания акта. Дополнительный выезд стоит 6 000 рублей.',
    section('price','Стоимость услуг за месяц составляет 48 000 (сорок восемь тысяч) рублей.'),
    section('payment','Аванс 50%, остаток в течение 5 рабочих дней после подписания акта.'),
    section('subject','Дополнительный выезд стоит 6000,00 рублей.'));
  assert.deepEqual(codes(doc),[]);
  doc.sections[0].content='Плата за месяц 49 000 рублей.';
  doc.sections[1].content='Аванс в размере 60% до начала работ.';
  doc.sections[2].content='Дополнительный выезд стоит 6500 рублей.';
  assert.deepEqual(codes(doc),['meaning-monthly','meaning-advance','meaning-advance-due','meaning-visit-price']);
});

test('A deadline is scoped to an action and preserves the distinction between calendar and working days', () => {
  const doc=example('Проверить акт в течение 5 рабочих дней. Остаток в течение 5 рабочих дней. Устранить недостатки за 3 рабочих дня.',
    section('payment','Оставшаяся часть в течение пяти календарных дней.'),
    section('dutiesB','Заказчик рассматривает акт в течение 5 (пяти) рабочих дней.'),
    section('dutiesA','Устранить недостатки в течение 5 рабочих дней.'));
  assert.deepEqual(codes(doc),['meaning-balance-term','meaning-repair-term']);
  doc.sections[0].content='Оставшаяся часть в течение 5 рабочих дней.';
  doc.sections[2].content='Устранить недостатки в течение трёх рабочих дней.';
  assert.deepEqual(codes(doc),[]);
});

test('A deadline for a different payment cannot authorize a separate due date for an additional service', () => {
  const doc=example('Остаток оплачивается в течение 5 рабочих дней. Дополнительные выезды оплачиваются отдельно.',
    section('payment','4.2.3. Оплата дополнительных выездов производится в течение 5 рабочих дней.'));
  assert.deepEqual(codes(doc),['meaning-extra-due']);
  assert.deepEqual(codes(doc,'Дополнительные выезды оплачиваются в течение 5 рабочих дней.'),[]);
  doc.sections[0].content='Дополнительные выезды оплачиваются отдельно. Срок оплаты — <…>.';
  assert.deepEqual(codes(doc),[]);
});

test('Acceptance without objections needs a payment trigger if signature is missing', () => {
  const doc=example('',section('dutiesB','Если заказчик не направил возражения, услуги считаются принятыми.'),
    section('payment','Оставшаяся часть подлежит оплате в течение 5 дней после подписания акта.'));
  assert.deepEqual(codes(doc),['meaning-silent-acceptance']);
  doc.sections[0].content+=' Акт считается подписанным по истечении этого срока.';
  assert.deepEqual(codes(doc),[]);
  doc.sections[0].content='При отсутствии замечаний услуги считаются принятыми.';
  doc.sections[1].content='Оплата после подписания акта либо истечения срока на возражения.';
  assert.deepEqual(codes(doc),[]);
});

test('Private signatures, placeholders and daily sanctions are checked in their own clauses',()=>{
  const doc=example('Обе стороны действуют от своего имени.',
    section('parties','<…>, в лице <…>, действующего на основании <…>.'),
    section('other','[Иные обязанности, предусмотренные императивными нормами права]'),
    section('liability','В случае нарушения срока оказания услуг начисляются пени за каждый календарный день.'));
  assert.deepEqual(codes(doc),['meaning-signature','meaning-template','meaning-penalty']);
  doc.sections[1].content='Сторона [вносит / не вносит] аванс.';
  doc.sections[2].content='За нарушение срока оплаты начисляются пени за каждый календарный день.';
  const signing='Подписание через представителя по доверенности.';
  assert.deepEqual(codes(doc,signing),['meaning-payment-penalty']);
  assert.deepEqual(codes(doc,signing+' '+doc.sections[2].content),[]);
});

test('Sending the act needs its own confirmed deadline, even when review takes the same number of days',()=>{
  const doc=example('Заказчик рассматривает акт в течение 5 рабочих дней.',
    section('dutiesA','2.1.2. Представлять Заказчику акт сдачи-приёмки ежемесячно в течение 5 (пяти) рабочих дней.'),
    section('dutiesB','Заказчик рассматривает акт в течение пяти рабочих дней.'));
  doc.facts.acceptance='Представить акт в течение 5 рабочих дней.';
  assert.deepEqual(codes(doc),['meaning-act-delivery']);
  assert.deepEqual(codes(doc,'Направить акт за 5 календарных дней.'),['meaning-act-delivery']);
  assert.deepEqual(codes(doc,'Исполнитель направляет акт в течение пяти рабочих дней.'),[]);
  const returned='Заказчик направляет акт исполнителю в течение 5 рабочих дней.';
  assert.deepEqual(codes(doc,returned),['meaning-act-delivery']);
  doc.sections[0].content=returned;
  assert.deepEqual(codes(doc),[]);
  doc.sections[0].content='Направить акт исполнителю в течение 5 рабочих дней.';
  assert.deepEqual(codes(doc),[]);
  doc.sections[0].content='Исполнитель направляет акт в течение <…> рабочих дней.';
  assert.deepEqual(codes(doc),[]);
});

test('Payment and service penalties require independent rates and one combined service warning',()=>{
  const service='За нарушение срока оказания услуг начисляются пени 0,1% за каждый день.';
  const payment='В случае нарушения срока оплаты начисляются пени 0,1% за каждый календарный день.';
  const doc=example('',section('liability',service+'\n'+payment));
  doc.facts.liability=service+' '+payment;
  assert.deepEqual(codes(doc),['meaning-penalty','meaning-payment-penalty']);
  assert.match(consistencyIssues(doc)[0].detail,/ставку и ежедневное/);
  assert.deepEqual(codes(doc,payment),['meaning-penalty']);
  assert.deepEqual(codes(doc,service),['meaning-payment-penalty']);
  assert.deepEqual(codes(doc,service+' '+payment.replace('0,1%','0.10 %')),[]);
  assert.deepEqual(codes(doc,service+' '+payment.replace('0,1%','0,2%')),['meaning-payment-penalty']);
  assert.deepEqual(codes(doc,service+' '+payment.replace('0,1%','[0,1% / 0,2%]')),['meaning-payment-penalty']);
  doc.sections[0].content=service.replace(' за каждый день','');
  assert.deepEqual(codes(doc,payment),['meaning-penalty']);
  assert.deepEqual(codes(doc,service),[]);
  doc.sections[0].content='Пени за просрочку оплаты в размере <…>%.';
  assert.deepEqual(codes(doc),[]);
});

test('Leaving the rate blank does not settle how often a service penalty accrues',()=>{
  const text='За нарушение срока оказания услуг начисляются пени в размере <…> от стоимости услуг за каждый день просрочки.';
  const doc=example('Размер пеней ещё не согласован.',section('liability',text));
  const result=consistencyIssues(doc);
  assert.deepEqual(result.map(i=>i.id),['meaning-penalty']);
  assert.match(result[0].detail,/ежедневное начисление/);
  assert.doesNotMatch(result[0].detail,/ставку/);
  assert.deepEqual(codes(doc,'За нарушение срока оказания услуг начисляются пени за каждый день.'),[]);
  doc.sections[0].content=text.replace('срока оказания услуг','срока оплаты');
  assert.deepEqual(codes(doc,text),['meaning-payment-penalty']);
  doc.sections[0].content=text.replace('за каждый день просрочки','[за каждый день просрочки / однократно]');
  assert.deepEqual(codes(doc),[]);
});

test('Names in the preamble alone do not satisfy the standard signature block',()=>{
  const d=example('Подписывать будем лично.',section('parties','Иванов и Петров.'),section('details','Заказчик:\nТелефон\nИсполнитель:\nТелефон'));
  d.sections[1].title='РЕКВИЗИТЫ И ПОДПИСИ СТОРОН';
  d.facts={partyA:'Иванов',partyB:'Петров'};
  assert.deepEqual(codes(d),['meaning-details']);
  d.sections[1].content='Заказчик: Петров\nПодпись: ____\nИсполнитель: Иванов';
  assert.deepEqual(codes(d),['meaning-details']);
  d.sections[1].content+='\nПодпись: ____';
  assert.deepEqual(codes(d),[]);
  d.facts.partyB=d.facts.partyA;
  assert.deepEqual(codes(d),['meaning-details']);
  d.sections[1].content=d.sections[1].content.replace('Петров','Иванов');
  assert.deepEqual(codes(d),[]);
});

test('An arrival time does not imply a starting event or a deadline to hand over documents',()=>{
  const docs='Предоставить Исполнителю необходимую информацию и документацию для оказания услуг не позднее 5 (пяти) рабочих дней с даты подписания настоящего Договора.';
  const visit='Прибыть по критической заявке не позднее 4 часов с момента согласования такого выезда с Заказчиком.';
  const doc=example('Время прибытия по критической заявке — четыре часа. Акт рассматривают 5 рабочих дней.',
    section('dutiesB',docs),section('dutiesA',visit));
  assert.deepEqual(codes(doc),['meaning-input-documents','meaning-arrival-trigger']);
  assert.deepEqual(codes(doc,docs+' '+visit),[]);
  assert.deepEqual(codes(doc,docs+' Прибыть в течение 4 часов с момента поступления заявки.'),['meaning-arrival-trigger']);
  doc.sections[0].content=docs.replace('5 (пяти)','<…>');
  doc.sections[1].content='Прибыть в течение 4 часов.';
  assert.deepEqual(codes(doc),[]);
});

test('Distinct SLA timers are compared independently, without echoing private text',()=>{
  const doc=example('Начать удалённую диагностику в течение 1 часа. Время прибытия — четыре часа. Контакт agent@example.test.',
    section('dutiesA','Начать удалённую диагностику в течение 4 часов. Прибыть в офис в течение 1 часа.'));
  assert.deepEqual(codes(doc),['meaning-arrival','meaning-response']);
  assert.doesNotMatch(JSON.stringify(consistencyIssues(doc)),/agent@example/);
  doc.sections[0].content='Начать удалённую диагностику не позднее 1 часа. Прибыть в офис в течение 4 часов.';
  assert.deepEqual(codes(doc),[]);
});

test('An audit receives local warnings, fixed issues disappear, unresolved ones survive an empty model report',async t=>{
  const doc=example('Включено 8 часов удалённой поддержки.');
  const runtime={AI_CONTENT_ENABLED:'true', OPENAI_API_KEY:'synthetic-fixture', PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',
    PII_ANALYZER_TOKEN:'fixture-only-local-analysis-0000000000'};
  let calls=0;
  t.mock.method(globalThis,'fetch',async (url:URL,options:RequestInit)=>{
    if(String(url)===runtime.PII_ANALYZER_URL)return Response.json({profile:'ru-contract-v2',offsetUnit:'utf16',spans:[]});
    calls++;
    const data=JSON.parse(JSON.parse(String(options.body)).messages[1].content);
    if(data.candidateDraft)assert.ok(data.candidateDraft.issues.some((i:{id:string})=>i.id==='meaning-support'));
    const issues=data.candidateDraft ? data.candidateDraft.issues : [];
    const sections=data.expectedSections?.map((s:Section)=>({...s,content:s.id==='subject'
      ? (calls===1?'До 8 часов удалённой поддержки.':'8 часов удалённой поддержки.'):'Текст.'}));
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({sections,issues})}}]});
  });
  const result=await generate(runtime,doc,EMPTY_MATERIALS);
  assert.deepEqual(result.issues,[]);
  assert.equal(calls,2);
  doc.sections=[section('subject','До 8 часов удалённой поддержки.')];
  const found=await reviewAI(runtime,doc,EMPTY_MATERIALS);
  assert.deepEqual(found.map(i=>i.id),['meaning-support']);
  assert.equal(calls,3);
  assert.equal(checkedIssues(doc,doc.sections,found).length,1);
});
