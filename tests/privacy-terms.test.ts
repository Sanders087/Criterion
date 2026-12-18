import assert from 'node:assert/strict';
import test from 'node:test';
import { protectRequest, type PiiDetector, type PiiSpan } from '../lib/criterion/privacy.ts';
import { checkRoleReferences } from '../lib/criterion/privacy-roles.ts';
import { checkSerializedRequest } from '../lib/server/ai-egress.ts';

// Arbitrary synthetic values, independent of the pinned detector fixtures.
const code = '000009483162';
const ordinal = '900009483161';
const detect = (...rules: [string, string][]): PiiDetector => async texts => {
  const spans: PiiSpan[] = [];
  texts.forEach((text, textIndex) => {
    for (const [value, entityType] of rules) {
      for (let start=text.indexOf(value); start>=0; start=text.indexOf(value,start+value.length)) {
        spans.push({textIndex,start,end:start+value.length,entityType});
      }
    }
  });
  return {profile:'ru-contract-v2',offsetUnit:'utf16',spans};
};
const tokens = (s: string): string[] => s.match(/\[\[CRITERION_PII_[a-z0-9_]+\]\]/ig) ?? [];
const numbers = detect([code,'TAX_ID'],[ordinal,'TAX_ID']);

test('One number retains distinct references by purpose, regardless of entity order', async () => {
  for (const reverse of [false,true]) {
    const clauses = ['Артикул детали № '+code, 'ИНН продавца '+code, 'Код макета '+code];
    const context = (reverse ? [...clauses].reverse() : clauses).join('. ');
    const input = {instruction:'', data:{context, messages:[{role:'user',text:'📦 АРТИКУЛ: '+code}]}};
    const safe = await protectRequest(input,numbers);
    const data = safe.payload.data as typeof input.data;
    const types = tokens(data.context);
    if (reverse) types.reverse();
    assert.equal(new Set(types).size,3);
    assert.match(types[0],/_TERM_SKU_/);
    assert.match(types[1],/_TAX_ID_/);
    assert.match(types[2],/_TERM_LAYOUT_CODE_/);
    assert.equal(tokens(data.messages[0].text)[0],types[0]);
    assert.ok(!JSON.stringify(data).includes(code));
    assert.deepEqual(safe.restore(safe.payload),input);
    assert.throws(()=>safe.restore(types[0].replace('TERM_SKU','TERM_PRICE')),{code:'PII_RESTORE_FAILED'});
  }
});

test('Personal cues, replies to private questions, partial overlaps and keys retain conservative masks', async () => {
  const ip1='10.1.3.8', ip2='10.1.3.9';
  const input = {instruction:'',data:{
    ['Артикул '+code]:'Артикул '+code+'X',
    messages:[{role:'assistant',text:'Уточните номер паспорта.'},{role:'user',text:'Артикул '+code}],
    claims:['СНИЛС: код макета '+code, 'Артикул '+code+' — это мой ИНН.',
      'Выплата на карту: технологическая карта '+code, 'Код '+code, 'Артикул '+code+'/test',
      'IP участков '+ip1+' и '+ip2+' обозначены в схеме.', 'Артикул '+ordinal],
  }};
  const safe = await protectRequest(input,detect([ip1,'IP_ADDRESS'],[ip2,'IP_ADDRESS'],[code,'TAX_ID'],
    [ordinal,'TAX_ID'],[ordinal.slice(1),'PHONE']));
  const json=JSON.stringify(safe.payload);
  for (const value of [code,ordinal,ip1,ip2,'_TERM_']) assert.ok(!json.includes(value));
  assert.deepEqual(safe.restore(safe.payload),input);
});

test('An existing section can stay unchanged, but business tokens cannot become party details', async () => {
  for (const id of ['parties','details']) {
    const content = 'Артикул '+code;
    const detailsA = 'ИНН: '+code;
    const sections = [{id,content:id === 'details' ? detailsA+'\n'+content : content}];
    const input = {instruction:'',data:{context:content, facts:{detailsA},
      expectedSections:sections,candidateDraft:{sections},sections}};
    const safe = await protectRequest(input,numbers);
    const data = safe.payload.data as typeof input.data;
    const term = tokens(data.context)[0];
    assert.match(term,/_TERM_SKU_/);
    assert.match(data.facts.detailsA,/_DETAILSA_/);
    for (const old of [data.expectedSections, data.sections, data.candidateDraft.sections]) {
      assert.doesNotMatch(old[0].content,/_TERM_/);
      assert.doesNotThrow(()=>checkRoleReferences(data,{sections:old}));
    }
    assert.deepEqual(safe.restore(safe.payload),input);
    const mismatch = {code:'PII_ROLE_MISMATCH'};
    for (const field of ['partyA','partyB','detailsA','detailsB']) {
      assert.throws(()=>checkRoleReferences({facts:{}},{facts:{[field]:term}}),mismatch);
    }
    assert.throws(()=>checkRoleReferences({},{sections:[{id,content:term}]}),mismatch);
    assert.doesNotThrow(()=>checkRoleReferences({},{facts:{subject:term},sections:[{id:'subject',content:term}]}));
  }
});

test('Labels cannot grant an exemption from detection or the outbound scan', async () => {
  const input = {instruction:'',data:{context:'Артикул '+code}};
  await assert.rejects(protectRequest(input,detect([code,'TERM_SKU'])),{code:'PII_SPAN_INVALID'});
  const undetected = await protectRequest(input,detect());
  assert.deepEqual(undetected.payload,input);
  const body = JSON.stringify({messages:[{role:'system',content:''},{role:'user',content:JSON.stringify(input.data)}]});
  assert.throws(()=>checkSerializedRequest(body),{code:'PII_RESIDUAL_DETECTED'});
});

test('Explicitly labelled SKU and serial number cannot exchange valid references', async () => {
  const input = {instruction:'',data:{context:'Артикул '+code+', серийный номер товара '+ordinal+'.'}};
  const safe = await protectRequest(input,numbers);
  const [sku,serial] = tokens((safe.payload.data as {context:string}).context);
  assert.match(sku,/_TERM_SKU_/);
  assert.match(serial,/_TERM_SERIAL_/);
  assert.deepEqual(safe.restore(safe.payload),input);
  assert.equal(safe.restore('Серийный номер товара — '+serial+'. Артикул: '+sku),
    'Серийный номер товара — '+ordinal+'. Артикул: '+code);
  assert.throws(()=>safe.restore('Артикул '+serial+', серийный номер товара '+sku+'.'),{code:'PII_RESTORE_FAILED'});
  assert.throws(()=>safe.restore('ИНН продавца: '+sku),{code:'PII_RESTORE_FAILED'});
  assert.throws(()=>safe.restore('Номер карты — '+serial),{code:'PII_RESTORE_FAILED'});
});
