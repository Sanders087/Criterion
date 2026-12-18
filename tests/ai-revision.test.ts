import assert from 'node:assert/strict';
import test from 'node:test';
import {generate} from '../lib/criterion/ai.ts';
import {makeContract,EMPTY_MATERIALS,type Section} from '../lib/criterion/domain.ts';
import {prepareRevision,resolveRevision} from '../lib/criterion/revision-preview.ts';
import {applyChanges,restrictRevision} from '../lib/criterion/revision.ts';

const section=(id:string,content:string):Section=>({id,title:id,content});
const before=[
  section('parties','Иванов и Петров, совместно именуемые «Стороны».'),
  section('subject','1.3. Согласовать с Исполнителем.\r\n1.4. Два плановых выезда до 3 часов каждый и 8 часов поддержки.'),
  section('dutiesA','2.1.2. В течение 5 (пяти) рабочих дней предоставить Заказчику акт.\n2.1.3. Устранить недостатки за 3 дня.'),
  section('dutiesB','3.1.1. Предоставить Исполнителю документацию в течение 5 рабочих дней.\n3.1.2. Рассмотреть акт в течение 5 рабочих дней.'),
  section('payment','4.1. Аванс 50%. Срок внесения аванса — <…>.\n4.2. Оплата по предоставленному акту.'),
  section('liability','6.2. Пени за нарушение срока оказания услуг 0,1% от стоимости.\n6.3. За просрочку оплаты Заказчиком начисляются пени 0,1% в день.'),
  section('details','Подпись: __________'),
];
const request='Каждый из двух плановых выездов длится до 3 часов, а не ровно 3 часа. Аванс 50%, конкретный срок выплаты аванса не согласован, оставьте его незаполненным. Срок передачи исходных документов, срок отправки акта и размеры пеней мы тоже не согласовали, оставьте для них пропуски. Остальные условия оставьте без изменений.';
const wanted=structuredClone(before);
wanted[2].content=wanted[2].content.replace('5 (пяти) рабочих дней','<…>');
wanted[3].content=wanted[3].content.replace('5 рабочих дней','<…>');
wanted[5].content=wanted[5].content.replaceAll('0,1%','<…>');
const noisy=structuredClone(wanted);
noisy[0].content='Изменённая преамбула';
noisy[1].content='1.3. Без согласования.\n1.4. Один выезд.';
noisy[2].content=noisy[2].content.replace('3 дня','45 дней');
noisy[3].content=noisy[3].content.replace('Исполнителю ','').replace('5 рабочих дней','1 день');
noisy[4].content='4.1. Аванс 100% и включить новую обязанность.';
noisy[5].content=noisy[5].content.replace('Заказчиком ','').replace('в день','в час');
noisy[6].content='Другая подпись';

test('Keep every byte around requested values, including neighbouring terms, recipients and newlines',()=>{
  const snapshot=structuredClone(before);
  assert.deepEqual(restrictRevision(before,noisy,request),wanted);
  assert.deepEqual(before,snapshot);
  assert.deepEqual(restrictRevision(wanted,noisy,request),wanted);
});

test('Lost, duplicated or renumbered target rejects the complete operation',()=>{
  for (const text of ['6.2. Пени <…>', '6.3. <…>\n6.3. <…>\n6.2. <…>', '6.2. Пени <…>\n7.3. Пени <…>']) {
    const bad=structuredClone(noisy);
    bad[5].content=text;
    assert.deepEqual(restrictRevision(before,bad,request),before);
  }
  assert.deepEqual(restrictRevision(before,noisy,'Проверьте условия.'),before);
  assert.deepEqual(restrictRevision(before,noisy,'Не меняйте размеры пеней, оставьте пропуски.'),before);
});

test('A replacement must be unique and literal, and can be constrained by a clause number',()=>{
  const doc=[section('sale','1.1. В городе Тула.\n1.2. В городе Тула.')];
  const other=[section('sale','1.1. В городе Казань.\n1.2. В городе Казань. Увеличить цену.')];
  assert.deepEqual(restrictRevision(doc,other,'Замените «Тула» на «Казань»'),doc);
  assert.equal(restrictRevision(doc,other,'В пункте 1.2 замените «Тула» на «Казань».')[0].content,
    '1.1. В городе Тула.\n1.2. В городе Казань.');
  assert.deepEqual(restrictRevision(doc,other,'В пункте 1.3 замените «Тула» на «Казань»'),doc);
  assert.deepEqual(restrictRevision(doc,other,'В пункте 1.1 замените «Тула» на «Омск»'),doc);
});

test('Price, advance and capped visits are separate values and must match the request',()=>{
  const doc=[section('price','5.1. Цена за месяц 45 000 рублей.'),section('payment','4.1. Аванс 40% за месяц.'),
    section('subject','1.2. Два плановых выезда по 3 часа и 8 часов поддержки.')];
  const next=[section('price','5.1. Цена за месяц 50 000 рублей.'),section('payment','4.1. Аванс 30% за месяц.'),
    section('subject','1.2. Два плановых выезда до 3 часов и 8 часов поддержки.')];
  assert.deepEqual(restrictRevision(doc,next,'Аванс 30%.'),[doc[0],next[1],doc[2]]);
  assert.deepEqual(restrictRevision(doc,next,'Измените цену на 50 000 рублей.'),[next[0],doc[1],doc[2]]);
  assert.deepEqual(restrictRevision(doc,next,'Измените цену на 60 000 рублей.'),doc);
  assert.deepEqual(restrictRevision(doc,next,'Два плановых выезда до 3 часов.'),[doc[0],doc[1],next[2]]);
});

test('Review of the act and settlement use independent deadlines. A point narrows an ambiguous period',()=>{
  const base=[section('a','1.1. Проверить акт в течение 5 рабочих дней.\r\n1.2. Оплатить остаток за 5 рабочих дней.'),
    section('b','2.1. Срок оплаты составляет 5 рабочих дней.')];
  const next=base.map(s=>({...s,content:s.content.replaceAll('5 рабочих дней','7 календарных дней')}));
  assert.deepEqual(restrictRevision(base,next,'Срок оплаты 7 календарных дней.'),base);
  assert.deepEqual(restrictRevision(base,next,'В пункте 2.1 установите срок оплаты 7 календарных дней.'),[base[0],next[1]]);
  assert.equal(restrictRevision(base,next,'Срок проверки акта 7 календарных дней.')[0].content,
    base[0].content.replace('5 рабочих дней','7 календарных дней'));
  for (const instruction of ['Не меняйте срок оплаты в пункте 2.1 на 7 календарных дней.',
    'В пункте 2.1 срок оплаты 7 календарных дней?', 'В пункте 2.1 срок оплаты 7 или 10 календарных дней.',
    'В пункте 8.8 срок оплаты 7 календарных дней.'])
    assert.deepEqual(restrictRevision(base,next,instruction),base);
});

test('Complete point text can only come from the request and its original number is immutable',()=>{
  const doc=[section('other','  7.1. Первое условие.\n  7.2. Второе условие.')];
  const wanted='Договор может быть расторгнут по соглашению.';
  const proposal=[section('other','7.1. Иное условие.\n7.2. '+wanted+' Добавлен штраф.')];
  assert.equal(restrictRevision(doc,proposal,'Пункт 7.2 изложить в редакции: «'+wanted+'»')[0].content,
    '  7.1. Первое условие.\n  7.2. '+wanted);
  assert.deepEqual(restrictRevision(doc,proposal,'Пункт 7.2 изложить в редакции: «9.1. '+wanted+'»'),doc);
});

test('An omitted explicit point and a protected role cannot accidentally broaden a request',()=>{
  const doc=[section('price','5.1. Цена за месяц 45 000 рублей.'),section('details','Банк. Цена 20 000 рублей.')];
  const changed=doc.map(s=>({...s,content:s.content.replace(/\d+ 000/,'50 000')}));
  for(const text of ['Изменить цену в п. 9.1 на 50 000 рублей.', 'В п. 9.1 цена 50 000 рублей.',
    'Например, цена 50 000 рублей.', 'Цена 50 000 рублей или 45 000 рублей.', 'Цена 50 000 рублей?'])
    assert.deepEqual(restrictRevision(doc,changed,text),doc);
  assert.deepEqual(restrictRevision(doc,changed,'Установите цену в п. 5.1 на 50 000 рублей.'),[changed[0],doc[1]]);
});

test('Review only sees approved edits. Its own additional changes are quarantined too',async t=>{
  const doc=makeContract('services','ai');
  doc.sections=structuredClone(before);
  const runtime={AI_CONTENT_ENABLED:'true', OPENAI_API_KEY:'synthetic-fixture', PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',
    PII_ANALYZER_TOKEN:'fixture-only-local-analysis-0000000000'};
  let calls=0;
  t.mock.method(globalThis,'fetch',async(url:URL,options:RequestInit)=>{
    if(String(url)===runtime.PII_ANALYZER_URL)return Response.json({profile:'ru-contract-v2',offsetUnit:'utf16',spans:[]});
    const {messages}=JSON.parse(String(options.body)), data=JSON.parse(messages[1].content);
    assert.ok(!messages[0].content.includes(request));
    assert.deepEqual(data.expectedSections,before);
    if (++calls===2) assert.deepEqual(data.candidateDraft.sections,wanted);
    const changed=structuredClone(noisy);
    if (calls===2) changed[2].content+=' Добавить штраф.';
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({sections:changed,issues:[]})}}]});
  });
  const result=await generate(runtime,doc,EMPTY_MATERIALS,request);
  assert.equal(calls,2);
  assert.deepEqual(result.sections,wanted);
  assert.deepEqual(doc.sections,before);
});

test('Each combination of the four office edits changes only the chosen values, even in one section',()=>{
  for (let mask=0;mask<16;mask++) {
    const doc=makeContract('services','ai');
    doc.stage='review';
    doc.sections=structuredClone(before);
    doc.issues=[{id:'old',severity:'info',title:'old',detail:'old'}];
    const initial=structuredClone(doc);
    prepareRevision(doc,request,{sections:wanted,issues:[{id:'audited',severity:'info',title:'all',detail:'all'}]});
    const p=doc.pendingRevision!;
    assert.deepEqual(p.changes.map(c=>c.point),['2.1.2','3.1.1','6.2','6.3']);
    for (const change of p.changes) {
      const current=doc.sections.find(s=>s.id===change.sectionId)!;
      assert.equal(current.content.slice(change.start,change.start+change.before.length),change.before);
      assert.equal(change.after,'<…>');
    }
    const selected=p.changes.filter((_,index)=>mask & (1<<index)).reverse();
    assert.deepEqual(doc.sections,initial.sections);
    assert.deepEqual(doc.messages,initial.messages);
    assert.deepEqual(doc.issues,initial.issues);
    assert.deepEqual(doc.versions,initial.versions);
    const expected=structuredClone(before);
    if(mask&1)expected[2]=wanted[2];
    if(mask&2)expected[3]=wanted[3];
    expected[5].content=before[5].content.split('\n').map((line,i)=>
      mask & (4<<i)?line.replace('0,1%','<…>'):line).join('\n');
    resolveRevision(doc,p.id,selected.map(c=>c.id),'2026-12-18T12:00:00Z');
    assert.equal(doc.pendingRevision,undefined);
    assert.deepEqual(doc.sections,expected);
    assert.equal(doc.versions.length,mask?1:0);
    if(!mask)assert.deepEqual(doc,initial);
    else {
      assert.deepEqual(doc.versions.at(-1)?.sections,expected);
      assert.equal(doc.issues.some(i=>i.id==='audited'),mask===15);
      assert.equal(!!doc.reviewedAt,mask===15);
      assert.equal(doc.messages.at(-1)?.text.includes(request),mask===15);
      if(mask!==15)for (const change of p.changes)
        assert.equal(doc.messages.at(-1)?.text.includes(change.point),selected.includes(change));
    }
  }
});

test('Partial confirmation supersedes the earlier advance without approving a rejected price',()=>{
  const doc=makeContract('services','ai');
  doc.facts={payment:'Аванс 20%',price:'Стоимость 45 000 рублей в месяц.'};
  doc.sections=[section('payment','4.1. Аванс 20%.'),section('price','5.1. Стоимость 45 000 рублей в месяц.')];
  const sections=[section('payment','4.1. Аванс 30%.'),section('price','5.1. Стоимость 60 000 рублей в месяц.')];
  prepareRevision(doc,'Аванс 30%. Стоимость 60 000 рублей в месяц.',{sections,issues:[]});
  const p=doc.pendingRevision!;
  resolveRevision(doc,p.id,[p.changes[0].id],'now');
  assert.match(doc.messages.at(-1)!.text,/аванс 30%/);
  assert.doesNotMatch(doc.messages.at(-1)!.text,/60 000/);
  assert.equal(doc.sections[1].content,'5.1. Стоимость 45 000 рублей в месяц.');
  assert.ok(!doc.issues.some(i=>i.id==='meaning-advance'||i.id==='meaning-monthly'));
});

test('Offsets use UTF-16 and the original source for multiple replacements within one line',()=>{
  const text='📎 В течение 5 рабочих дней предоставить акт, ставка 0,1%.';
  const base=[section('a',text)];
  const changes=['5 рабочих дней','0,1%'].map(before=>({
    before,start:text.indexOf(before),sectionId:'a',point:'',after:'<…>',
  }));
  assert.equal(applyChanges(base,changes.slice().reverse())?.[0].content,'📎 В течение <…> предоставить акт, ставка <…>.');
  assert.equal(applyChanges(base,[changes[1]])?.[0].content,text.replace('0,1%','<…>'));
  assert.equal(base[0].content,text);
  assert.equal(applyChanges(base,[changes[0],changes[0]]),undefined);
  assert.equal(applyChanges(base,[{...changes[0],sectionId:'missing'}]),undefined);
  assert.equal(applyChanges(base,[{...changes[1],after:'x'.repeat(18000)}]),undefined);
  assert.equal(applyChanges(base,[{...changes[1],start:changes[1].start-1}]),undefined);
});

test('An unexpected proposal, stale text or invalid decision cannot change or lose the preview',()=>{
  const doc=makeContract('services','ai');
  doc.sections=structuredClone(before);
  assert.throws(()=>prepareRevision(doc,request,{sections:noisy,issues:[]}));
  assert.equal(doc.pendingRevision,undefined);
  prepareRevision(doc,request,{sections:wanted,issues:[]});
  const p=doc.pendingRevision!,chosen=p.changes[0].id;
  for(const selection of [['unknown'],[chosen,chosen],[chosen,'unknown']]) {
    const prior=structuredClone(doc);
    assert.throws(()=>resolveRevision(doc,p.id,selection,'now'));
    assert.deepEqual(doc,prior);
  }
  doc.sections[2].content='Версия уже поменялась.';
  const prior=structuredClone(doc);
  assert.throws(()=>resolveRevision(doc,p.id,[chosen],'now'));
  assert.deepEqual(doc,prior);
  assert.throws(()=>resolveRevision(doc,'other',[],'now'));
  assert.deepEqual(doc,prior);
});
