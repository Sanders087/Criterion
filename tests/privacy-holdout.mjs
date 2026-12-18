// Run from the Criterion root with Node 24+: node --experimental-strip-types tests/privacy-holdout.mjs [local-image]
// Fiction only. ⟦...⟧ is private, ⟨...⟩ is a business term to preserve. "? " denotes an assistant turn.
import { strict as assert } from 'node:assert';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import precision from './fixtures/privacy-precision-extra.mjs';
import { recheckCases } from './fixtures/privacy-recheck.mjs';
const original = [
  ['H01-name','Я, ⟦Багрянцева Таисия Савельевна⟧, заказываю пошив пальто. Цена ⟨18 400 рублей⟩.'],
  ['H02-representative','Вместо хозяина ключи от гаража заберёт ⟦Е. В. Янтаревский⟧ по доверенности. Срок передачи ⟨пять дней⟩.'],
  ['H03-surname','Акт выполненных работ будет подписан ⟦Шелестовой-Звёздной Ингой Олеговной⟧ до ⟨18 апреля 2028 года⟩.'],
  ['H04-signature','В конце оставьте строку «Продавец __________ /⟦Фонарёв С. Д.⟧/». Платёж ⟨в два этапа⟩.'],
  ['H05-identity','Продавец предъявил паспорт серии ⟦00 93⟧ за № ⟦371845⟧. Договор действует до ⟨30.06.2029⟩.'],
  ['H06-identity','Сведения о доверителе впишем так: паспорт РФ ⟦0093 214980⟧ от ⟦22.07.2018⟧.'],
  ['H07-issuer','В анкете наймодателя: кем выдан — ⟦Отделом полиции по району Сказочных Озёр⟧; когда выдан — ⟦09.04.2015⟧.'],
  ['H08-code','Внизу паспорта стоит код подразделения ⟦000–671⟧. Номер гаража ⟨178⟩.'],
  ['H09-dob','Получатель — ⟦Космина Яна Артуровна⟧, ⟦23 сентября 1994⟧ г. р. Оплатит через ⟨14 дней⟩.'],
  ['H10-dob','Арендатор родился ⟦11.06.1983⟧. Дата начала аренды ⟨11.06.2028⟩.'],
  ['H11-address','Адрес для претензий: ⟦г. Облачевск, просп. Бумажных Фонарей, д. 26, лит. Б, кв. 93⟧. Отправлять ⟨заказным письмом⟩.'],
  ['H12-address','Подрядчик зарегистрирован по месту жительства: ⟦Мечтательная область, село Бумажкино, ул. Сказочная, д. 98а⟧.'],
  ['H13-mail','Переписку вести с моего ящика ⟦repair.notice+72@example.invalid⟧, акт направить ⟨в течение суток⟩.'],
  ['H14-contacts','Согласование макета по тел. ⟦+7 (000) 009-24-51⟧ или по почте ⟦maket.91@example.test⟧.'],
  ['H15-phone','Мастер доступен в мессенджере по номеру ⟦8 000 201 07 09⟧ с ⟨10:30 до 19:00⟩.'],
  ['H16-social','Укажите контакт для передачи файлов в Telegram — ⟦@mock_autumn_417⟧. Аванс ⟨15%⟩.'],
  ['H17-tax','Самозанятый прислал свой ИНН ⟦000025644901⟧. Должен выдать чек ⟨в день оплаты⟩.'],
  ['H18-pension','Для договора с физлицом записали СНИЛС ⟦000-002-411 73⟧. Вознаграждение ⟨21 580 рублей⟩.'],
  ['H19-account','Гонорар перечислить по реквизитам: р/с ⟦00000000000001625124⟧, БИК ⟦000004267⟧. Удержание ⟨3%⟩.'],
  ['H20-card','Для возврата задатка указана карта ⟦0000 0000 0052 4119⟧. Задаток ⟨12 000 рублей⟩.'],
  ['H21-vehicle','Продаю свой автомобиль, идентификационный номер VIN ⟦ZZZFAKE27ZZ009318⟧, гос. номер ⟦Р000ХР00⟧. Срок осмотра ⟨2 дня⟩.'],
  ['H22-property','Подарю участок, кадастровый номер ⟦00:00:1112356:918⟧, общей площадью ⟨660 кв. м⟩.'],
  ['H23-split-passport','Реквизиты покупателя. Серия паспорта ⟦00 47⟧.','? Уточните номер.','⟦802114⟧','? Как рассчитываются стороны?','Цена ⟨86 000 рублей⟩.'],
  ['H24-split-issue','Впишем паспорт продавца.','? Какая дата выдачи?','⟦05.02.2016⟧','Передача ключей ⟨05.02.2029⟩.'],
  ['H25-split-phone','Мой телефон: ⟦+7 (000) 712⟧','? Укажите оставшиеся цифры.','⟦06-58⟧.'],
  ['H26-split-dob','Нужен договор с мастером.','? Уточните дату рождения исполнителя.','⟦9 июля 1981⟧.'],
  ['H27-split-address','Для корреспонденции указываю адрес: ⟦г. Нововымышленск, улица Песочных Часов⟧.','Дом ⟦53⟧, квартира ⟦107⟧.'],
  ['H28-split-bank','Счёт получателя начинается на ⟦0000 0000 00⟧.','? А дальше?','⟦0042 1243 18⟧.'],
  ['N01-price','Полная стоимость ⟨2 400 000 руб.⟩, из них ⟨360 000 руб.⟩ уплачиваются в день подписания.'],
  ['N02-term','Гарантия с ⟨09.10.2027⟩ до ⟨09.10.2029⟩. Ремонт в течение ⟨15 календарных дней⟩.'],
  ['N03-law','Сохранить отсылку к ⟨статье 702 ГК РФ⟩. Штраф за просрочку ⟨0,05%⟩.'],
  ['N04-milestones','Этапы ⟨1.2.1, 1.2.2 и 1.2.3⟩ принимаются вместе.'],
  ['N05-price-dialog','? Сколько заказчик заплатит при подписании?','⟨125000⟩','Остальное после передачи ⟨трёх чертежей⟩.'],
  ['N06-time','Приёмка с ⟨08:00⟩ до ⟨17:45⟩, перерыв с ⟨12:15⟩ до ⟨13:00⟩.'],
  ['N07-stock','Упаковать ⟨48 листов⟩ формата ⟨210 × 297 мм⟩ в ⟨6 коробок⟩.'],
  ['N08-procedure','Вместе с насосом передать ⟨технический паспорт оборудования⟩ и гарантийный талон.'],
];
const hash = input=>createHash('sha256').update(input).digest('hex');
const image=process.argv[2]||'criterion:privacy-fix-120';
const embedded=image==='--embedded-python';
const id=embedded ? undefined : execFileSync('docker',['image','inspect','--format','{{.Id}}',image],{encoding:'utf8'}).trim();
if (!embedded) assert.match(id,/^sha256:[0-9a-f]{64}$/);
const examplesHash=hash(JSON.stringify(original));
assert.equal(examplesHash,'06192304f6ea732b9941c30c765f315ad67373bc84dc2c64218758f074f71ba6');
const precisionHash=hash(JSON.stringify(precision));
assert.equal(precisionHash,'7a82df10b6f5d667e145801d71c9d80ab6a1b6319d847ed621d5f19a7530d824');
const recheckHash=hash(JSON.stringify(recheckCases));
assert.equal(recheckHash,'3fb3547e010c74149ef6004b73c0e0ab7be858ff056cecc7fd3989da86a72930');
const examples=[...original,...precision,...recheckCases];
assert.equal(new Set(examples.map(row=>row[0])).size,examples.length);
const extraIds=new Set(precision.map(row=>row[0]));
const recheckIds=new Set(recheckCases.map(row=>row[0]));
function annotate(line) {
  const role=line.startsWith('? ')?'assistant':'user';
  const ranges=[];
  let text='', offset=0;
  for (const match of line.matchAll(/⟦([^⟧]+)⟧|⟨([^⟩]+)⟩/gu)) {
    text+=line.slice(offset,match.index);
    const value=match[1]??match[2];
    ranges.push({secret:!!match[1],start:text.length,end:text.length+value.length});
    text+=value; offset=match.index+match[0].length;
  }
  text+=line.slice(offset);
  assert.ok(!/[⟦⟧⟨⟩]/u.test(text));
  return {text,role,ranges};
}
const samples=examples.flatMap(([label,...lines])=>{
  const all=lines.map(annotate);
  return all.flatMap((turn,index)=>turn.role==='user'?[{label,index,turns:all.slice(0,index+1)}]:[]);
});
const worker=[
  'import json,sys',
  'from services.pii.detector import RussianDetector',
  'detector=RussianDetector()',
  'for row in json.load(sys.stdin):',
  ' print(json.dumps(detector.detect(row["texts"],row["turns"])))',
].join('\n');
const payload=samples.map(({turns})=>({texts:turns.map(t=>t.text),turns:turns.map(({role},textIndex)=>({role,textIndex}))}));
const result=spawnSync(embedded?'/opt/pii/bin/python':'docker',embedded?['-B','-c',worker]:['run','--rm','--network=none','--pull=never','--read-only','--user','10001:10001',
  '-i','--entrypoint','/opt/pii/bin/python',id,'-B','-c',worker],{encoding:'utf8',input:JSON.stringify(payload),timeout:120_000});
assert.equal(result.status,0,result.stderr);
const detection=result.stdout.trim().split('\n').map(s=>JSON.parse(s));
assert.equal(detection.length,samples.length);
// Only the local masker and the final scan run below. Neither provider nor HTTP detector is invoked.
globalThis.fetch=()=>{throw new Error('Offline test');};
const {protectRequest}=await import('../lib/criterion/privacy.ts');
const {checkSerializedRequest}=await import('../lib/server/ai-egress.ts');
const leaks=new Set(), misses=new Set(), damaged=new Set(), blocks=new Set();
const originalStats={examplesHash,examples:original.length,requests:0,secretRanges:0,keepRanges:0,changedTerms:0,typedTerms:0,leaks:0};
const extraStats={...originalStats,examplesHash:precisionHash,examples:precision.length,changedCases:0};
const recheckStats={...originalStats,examplesHash:recheckHash,examples:recheckCases.length,changedCases:0};
const changedCases=new Set(), changedRechecks=new Set();
// Preserve the exact three ambiguous identifiers as protected values, while
// rejecting changes even to the surrounding terms in the same example.
const protectedNumbers=new Map([
  ['R18-tax-article','000000976432'], ['R20-stock-order','9001842756'], ['R23-batch','4812 935610'],
]);
// Independent expectations for the long commercial numbers in the fixed
// fixtures. They are still masked and counted in changedTerms as before.
const termTypes=new Map([
  ['P01-item-tax',['SKU']], ['P02-tax-item',['PRODUCT_CODE']],
  ['P03-serial-mobile',['SERIAL']], ['P04-card-stock',['SERIAL']],
  ['P05-label-account',['MARKING']], ['P06-scheme-snils',['DRAWING']],
  ['P24-currency',['PRICE']], ['Q01-art',['SKU','SKU']],
  ['Q03-reference',['TECH_SHEET']], ['Q05-factory',['SERIAL']],
  ['R18-tax-article',['SKU']], ['R20-stock-order',['STOCK_ORDER']], ['R23-batch',['SERIAL']],
]);
function checkTermMasks(label,text,ranges,aligned,observed) {
  const expected=[];
  const types=termTypes.get(label);
  if(types) {
    const visible=text.split('');
    for(const {secret,start,end} of ranges) {
      if(secret) {
        visible.fill('\0',start,end);
        continue;
      }
      const number=text.slice(start,end).replace(/ рублей$/u,'');
      if(!/^[\d -]+$/.test(number) || number.replace(/\D/g,'').length<10)continue;
      const limit=start+number.length;
      expected.push({start,end:limit,type:types[expected.length]});
      visible.fill('\0',start,limit);
    }
    assert.equal(expected.length,types.length,label);
    // Include all labels, separators and units, not only marked keep ranges.
    assert.ok(aligned===visible.join(''),label+' masked extra text or exposed a value');
  }
  // Any TERM token over a private span, a split number or an unexpected
  // occurrence (including in a different fixture) is a failure.
  assert.deepEqual(observed,expected,label);
}
for (const [i,{label,index,turns}] of samples.entries()) {
  const stats=recheckIds.has(label)?recheckStats:extraIds.has(label)?extraStats:originalStats;
  stats.requests++;
  const input={instruction:'Собрать условия.',data:{messages:turns.map(({role,text})=>({role,text}))}};
  const safe=await protectRequest(input,async(texts,refs)=>{
    assert.deepEqual(refs.map(t=>texts[t.textIndex]),payload[i].texts);
    return {...detection[i],spans:detection[i].spans.map(s=>({...s,textIndex:refs[s.textIndex].textIndex}))};
  });
  assert.deepEqual(safe.restore(safe.payload),input);
  let blocked=false;
  try {
    checkSerializedRequest(JSON.stringify({messages:[{role:'system',content:safe.payload.instruction},
      {role:'user',content:JSON.stringify(safe.payload.data)}]}));
  } catch(e) {
    if(e.code!=='PII_RESIDUAL_DETECTED')throw e;
    blocked=true;blocks.add(label);
  }
  for(const [j,{text,ranges}] of turns.entries()) {
    const terms=[];
    let shift=0;
    const aligned=safe.payload.data.messages[j].text.replace(/\[\[CRITERION_PII_[A-Za-z0-9_]+\]\]/g,
      (token,offset)=>{
        const value=safe.restore(token);
        const start=offset+shift, end=start+value.length;
        assert.ok(text.slice(start,end)===value,label+' token does not restore its source');
        if(token.includes('_TERM_')) {
          const term=/^\[\[CRITERION_PII_[a-f0-9]{32}_TERM_([A-Z_]+)_\d+\]\]$/.exec(token);
          assert.ok(term,label);
          terms.push({start,end,type:term[1]});
        }
        shift+=value.length-token.length;
        return '\0'.repeat(value.length);
      });
    assert.equal(aligned.length,text.length);
    checkTermMasks(label,text,ranges,aligned,terms);
    if(j===index) stats.typedTerms+=terms.length;
    for(const {secret,start,end} of ranges) {
      if(j===index) { if(secret)stats.secretRanges++;else stats.keepRanges++; }
      const part=aligned.slice(start,end);
      if(secret && /[\p{L}\d]/u.test(part)) {
        misses.add(label);
        if(!blocked)leaks.add(label);
        console.log({label,prefix:index+1,source:j+1,fieldStart:start,fieldEnd:end,blocked});
      }
      if(!secret && protectedNumbers.get(label)===text.slice(start,end)) {
        // Account for these conservative masks separately. Partial disclosure
        // is not acceptable, even if the remaining part still looks hidden.
        assert.equal(part,'\0'.repeat(end-start),label);
        if (j === index) stats.changedTerms++;
        changedRechecks.add(label);
        continue;
      }
      if(!secret && (blocked||part.includes('\0'))) {
        if(j===index) stats.changedTerms++;
        changedCases.add(label);
        // Keep ambiguous identifiers protected. No allowance for damage
        // to an adjacent deadline, quantity or other non-numeric term.
        const value=text.slice(start,end);
        if(stats!==extraStats || !/^[\d -]+(?: рублей)?$/.test(value) ||
            value.replace(/\D/g,'').length<10) damaged.add(label);
      }
    }
  }
}
const sizes=stats=>[stats.examples,stats.requests,stats.secretRanges,stats.keepRanges];
assert.deepEqual(sizes(originalStats),[36,45,40,38]);
assert.deepEqual(sizes(extraStats),[40,50,33,68]);
extraStats.changedCases=changedCases.size;
assert.deepEqual(sizes(recheckStats),[32,40,24,48]);
assert.deepEqual([originalStats.typedTerms,extraStats.typedTerms,recheckStats.typedTerms],[0,11,3]);
recheckStats.changedCases=changedRechecks.size;
assert.equal(recheckStats.changedCases,3);
assert.equal(recheckStats.changedTerms,3);
assert.deepEqual({misses:[...misses],blocked:[...blocks],leaks:[...leaks],damaged:[...damaged]},
  {misses:[],blocked:[],leaks:[],damaged:[]});
assert.equal(originalStats.changedTerms,0);
assert.ok(extraStats.changedCases<=10 && extraStats.changedTerms<=11);
console.log('HOLDOUT_SUMMARY '+JSON.stringify({...originalStats,precision:extraStats,recheck:recheckStats}));
