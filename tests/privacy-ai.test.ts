import test from 'node:test';
import assert from 'node:assert/strict';
import { generate, interview, reviewAI } from '../lib/criterion/ai.ts';
import { makeContract, EMPTY_MATERIALS, type Section } from '../lib/criterion/domain.ts';
import { PrivacyError, type PiiSpan } from '../lib/criterion/privacy.ts';

const runtime = {
  AI_CONTENT_ENABLED: 'true',
  OPENAI_API_KEY: 'fixture-only-not-a-secret',
  OPENAI_MODEL: 'gpt-4.1-mini',
  PII_ANALYZER_URL: 'http://127.0.0.1:8100/analyze',
  PII_ANALYZER_TOKEN: 'fixture-only-private-analyzer-token',
};
const privateValues = ['Иванов Иван Петрович', 'test-person@example.test', '4510 123456', '+7 (900) 111-22-33'];
const completion = (data: unknown) => Response.json({
  choices: [{ message: { content: JSON.stringify(data) }, finish_reason: 'stop' }],
});

type FixtureData = { messages: {text:string}[]; candidateDraft?: {sections: Section[]}; facts: Record<string, string>; expectedSections: Section[]; sections: Section[]; requestedChange: string };

async function withGateway(
  respond: (data: FixtureData, providerBody: string, call: number) => Response,
  run: () => Promise<void>,
  analyzerFailure = false,
  mergedValues: string[] = [],
) {
  const original = globalThis.fetch;
  let providerCalls = 0, analyzerCalls = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url) === runtime.PII_ANALYZER_URL) {
      analyzerCalls++;
      if (analyzerFailure) return new Response('input could appear here', { status: 503 });
      const { texts } = JSON.parse(options?.body as string) as { texts: string[] };
      const spans: PiiSpan[] = [];
      texts.forEach((text, textIndex) => [...privateValues,...mergedValues].forEach(value => {
        for (let start = text.indexOf(value); start >= 0; start = text.indexOf(value, start + value.length)) {
          spans.push({ textIndex, start, end: start + value.length, entityType: 'PERSON' });
        }
      }));
      return Response.json({ profile: 'ru-contract-v2', offsetUnit: 'utf16', spans });
    }
    assert.equal(String(url), 'https://api.openai.com/v1/chat/completions');
    const body = options?.body as string;
    for (const value of privateValues) assert.ok(!body.includes(value), 'PII reached provider');
    assert.ok(!body.includes(runtime.PII_ANALYZER_TOKEN));
    assert.ok(!body.includes('originals'));
    providerCalls++;
    const request = JSON.parse(body);
    for (const turn of JSON.parse(request.messages[1].content).messages || []) {
      assert.deepEqual(Object.keys(turn).sort(), ['role','text']);
    }
    assert.match(request.messages[0].content, /защищённые обозначения/);
    return respond(JSON.parse(request.messages[1].content), body, providerCalls);
  };
  try {
    await run();
    return { providerCalls, analyzerCalls };
  } finally { globalThis.fetch = original; }
}

function document() {
  const doc = makeContract('services', 'ai');
  doc.facts = { partyA: privateValues[0], price: '45 000 рублей', detailsA: privateValues[2] };
  doc.context = 'Контакт: ' + privateValues[1];
  doc.messages.push({ id: 'test', role: 'user', text: privateValues.join('; '), at: '2026-11-14' });
  return doc;
}

test('Interview protects full history, facts, context and sources; restores facts and reply', async () => {
  const doc = document(), before = structuredClone(doc);
  const calls = await withGateway(data => completion({
    reply: 'Уточните данные ' + data.facts.partyA, facts: data.facts, ready: false,
  }), async () => {
    const result = await interview(runtime, doc, { ...EMPTY_MATERIALS, sources: privateValues[3] });
    assert.equal(result.facts.partyA, privateValues[0]);
    assert.match(result.reply, /Иванов Иван Петрович/);
    assert.deepEqual(doc, before);
  });
  assert.equal(calls.providerCalls, 1);
  assert.equal(calls.analyzerCalls, 1);
});

test('Generation and its second audit both protect templates, materials and restored draft', async () => {
  const doc = document(), before = structuredClone(doc);
  const template = [
    { id: 'parties', title: 'Стороны', content: privateValues[0] },
    { id: 'price', title: 'Цена', content: '45 000 рублей' },
    { id: 'details', title: 'Реквизиты', content: privateValues[2] },
  ];
  const calls = await withGateway(data => {
    assert.equal(data.facts.price, '45 000 рублей');
    const sections = data.expectedSections.map((s: Section) =>
      ({ ...s, content: s.id === 'parties' ? data.facts.partyA : s.content }));
    return completion({ sections, issues: [] });
  }, async () => {
    const result = await generate(runtime, doc, {
      prompt: privateValues[1], template: JSON.stringify(template), sources: privateValues[3],
    });
    assert.equal(result.sections[0].content, privateValues[0]);
    assert.equal(result.sections[2].content, privateValues[2]);
    assert.deepEqual(doc, before);
  });
  assert.equal(calls.providerCalls, 2);
  assert.equal(calls.analyzerCalls, 2);
});

test('Both passes lose the interval and repeat restored contacts, but the audited draft and first result are complete', async () => {
  const doc = document();
  doc.facts.term = 'С 01.12.2026 по 31.05.2027';
  doc.facts.detailsA = 'Телефон: ' + privateValues[3] + '.\nЭлектронная почта: ' + privateValues[1] + '.';
  const before = structuredClone(doc);
  const calls = await withGateway((data, body, call) => {
    const rules = JSON.parse(body).messages[0].content;
    assert.match(rules, /сохрани точную формулировку пользователя/);
    assert.match(rules, /срок внесения аванса — <…>/);
    if (call === 2) {
      const candidate = data.candidateDraft!.sections;
      assert.match(candidate.find(s => s.id === 'subject')!.content, /с 01\.12\.2026 по 31\.05\.2027/);
      assert.doesNotMatch(candidate.find(s => s.id === 'details')!.content, /Контактный телефон|E-mail/);
    }
    const [, mail, , phone] = data.messages.at(-1)!.text.split('; ');
    const sections = data.expectedSections.map(s => {
      if (s.id === 'subject') return { ...s, content: '1.1. Обслуживание компьютеров.' };
      if (s.id === 'parties') return { ...s, content: data.facts.partyA };
      if (s.id === 'details') return { ...s, content: [data.facts.detailsA, 'Контактный телефон: ' + phone, 'E-mail: ' + mail, 'Подпись:'].join('\n') };
      return s;
    });
    return completion({ sections, issues: [] });
  }, async () => {
    const { sections } = await generate(runtime, doc, EMPTY_MATERIALS);
    assert.match(sections.find(s => s.id === 'subject')!.content, /1\.2\. Срок оказания услуг — с 01\.12\.2026 по 31\.05\.2027\./);
    assert.equal(sections.find(s => s.id === 'details')!.content, doc.facts.detailsA + '\nПодпись:');
    assert.deepEqual(doc, before);
  });
  assert.equal(calls.providerCalls, 2);
});

test('A conflicting term fails after audit but an explicit revision is allowed to change it', async () => {
  const doc = makeContract('services', 'ai');
  doc.facts.term = 'С 01.12.2026 по 31.05.2027';
  const changed = 'Срок оказания услуг — с 01.12.2026 по 30.06.2027.';
  await withGateway(data => completion({ sections: data.expectedSections.map(s =>
    s.id === 'subject' ? { ...s, content: changed } : s), issues: [] }), async () => {
    await assert.rejects(() => generate(runtime, doc, EMPTY_MATERIALS), /Срок исполнения/);
    assert.equal(doc.sections.length, 0);
    doc.sections = ['subject', 'price', 'payment'].map(id => ({ id, title: id, content: 'Текст' }));
    doc.sections[0].content=changed.replace('30.06.2027','31.05.2027');
    const revised = await generate(runtime, doc, EMPTY_MATERIALS, 'Продлить до 30 июня 2027 г.');
    assert.equal(revised.sections[0].content, changed);
  });
});

test('Revision request and prior document are masked on both passes', async () => {
  const doc = document();
  doc.facts.privateMetadata = 'do-not-include';
  doc.sections = ['a', 'b', 'c'].map(id => ({ id, title: id, content: privateValues[0] }));
  const calls = await withGateway((data,body) => {
    assert.ok(!body.includes('do-not-include'));
    assert.ok(!('previousDocument' in data));
    assert.doesNotMatch(data.requestedChange, /Иванов/);
    return completion({ sections: data.expectedSections, issues: [] });
  }, async () => {
    const result = await generate(runtime, doc, EMPTY_MATERIALS, 'Добавить ' + privateValues[0]);
    assert.equal(result.sections[0].content, privateValues[0]);
  });
  assert.equal(calls.providerCalls, 2);
});

test('Review protects sections and restores PII in issue details', async () => {
  const doc = document();
  doc.sections = [{ id: 'a', title: 'Стороны', content: privateValues[0] }];
  await withGateway(data => completion({ issues: [{
    id: 'issue', severity: 'info', title: 'Проверить', detail: data.sections[0].content,
  }] }), async () => {
    const issues = await reviewAI(runtime, doc, EMPTY_MATERIALS);
    assert.equal(issues[0].detail, privateValues[0]);
  });
});

test('Unavailable analyzer means zero model calls and unchanged document', async () => {
  const doc = document(), before = structuredClone(doc);
  const calls = await withGateway(() => { throw new Error('must not reach model'); }, async () => {
    await assert.rejects(() => generate(runtime, doc, EMPTY_MATERIALS),
      error => error instanceof PrivacyError && error.code === 'PII_HTTP_ERROR' && error.upstreamStatus === 503);
    assert.deepEqual(doc, before);
  }, true);
  assert.equal(calls.providerCalls, 0);
});

test('A forged token from the model prevents a generated document from being accepted', async () => {
  const doc = document(), before = structuredClone(doc);
  const calls = await withGateway(data => completion({
    sections: data.expectedSections.map((s: Section) => ({
      ...s, content: '[[CRITERION_PII_foreign_PERSON_1]]',
    })), issues: [],
  }), async () => {
    await assert.rejects(() => generate(runtime, doc, EMPTY_MATERIALS), error =>
      error instanceof PrivacyError && error.code === 'AI_PII_RESTORE_FAILED' &&
      error.cause instanceof PrivacyError && error.cause.code === 'PII_RESTORE_FAILED');
    assert.deepEqual(doc, before);
  });
  assert.equal(calls.providerCalls, 1);
});

test('Party slots stay distinct for namesakes and preserve the exact form used by each side', async () => {
  const doc = document();
  doc.facts.partyB = doc.facts.partyA;
  doc.facts.detailsB = 'Петрову Петру Петровичу';
  const calls = await withGateway(({facts,expectedSections}) => {
    assert.notEqual(facts.partyA, facts.partyB);
    return completion({sections:expectedSections.map(s=>({...s, content:s.id === 'parties'
      ? facts.partyA + ' и ' + facts.partyB : s.id === 'details'
      ? [facts.partyB,facts.detailsB,facts.partyA,facts.detailsA].join('\n') : s.content})),issues:[]});
  },async () => {
    const result = await generate(runtime, doc, EMPTY_MATERIALS);
    assert.equal(result.sections.find(s=>s.id==='details')?.content,
      [doc.facts.partyB,doc.facts.detailsB,doc.facts.partyA,doc.facts.detailsA].join('\n'));
  });
  assert.equal(calls.providerCalls,2);
});

test('Personal signing binds the two masked references in the built-in preamble only', async () => {
  for (const scenario of ['personal', 'representative', 'revision', 'custom', 'assistant', 'negated']) {
    const doc = document();
    doc.facts.partyB = 'Другая сторона';
    doc.facts.detailsB = 'Иные реквизиты';
    doc.messages.push({ id:'last', role:scenario === 'assistant' ? 'assistant' : 'user', at:'2026-12-18',
      text:scenario === 'representative' ? 'Заказчик действует по доверенности.' :
        scenario === 'negated' ? 'Не будем подписывать лично.' : 'Город оставьте незаполненным. Подписывать будем лично.' });
    const template = [{id:'parties',title:'Стороны',content:'Свой текст'}, {id:'subject',title:'Предмет',content:'Работы'},
      {id:'details',title:'Подписи',content:'Подписи'}];
    const materials = {...EMPTY_MATERIALS, template:scenario === 'custom' ? JSON.stringify(template) : ''};
    if (scenario === 'revision') doc.sections = template;
    const calls = await withGateway(({facts:f,expectedSections},body) => {
      const preamble = expectedSections[0].content;
      assert.doesNotMatch(JSON.parse(body).messages[0].content, /CRITERION_PII_[a-f0-9]{32}/);
      if (scenario === 'personal') {
        assert.deepEqual(preamble.match(/\[\[CRITERION_PII_\w+\]\]/g),[f.partyA, f.partyB]);
        assert.doesNotMatch(preamble, /в лице|на основании/);
        const details = expectedSections.find(s=>s.id==='details')!.content;
        assert.deepEqual(details.match(/\[\[CRITERION_PII_\w+\]\]/g),[f.partyB,f.detailsB,f.partyA,f.detailsA]);
        assert.equal(details.match(/Подпись: _+/g)?.length, 2);
        assert.ok(details.startsWith('Заказчик: ' + f.partyB));
      } else if (['custom','revision'].includes(scenario)) assert.equal(preamble, 'Свой текст');
      else assert.match(preamble, /^<…>, в лице/);
      return completion({sections:expectedSections.map(s => ({ ...s,content:s.id === 'parties'
        ? scenario === 'personal' ? preamble : f.partyA + ' и ' + f.partyB
        : s.id === 'details' && scenario !== 'personal' ? f.detailsB + ' и ' + f.detailsA : s.content })),issues:[]});
    },async () => {
      const result = await generate(runtime,doc,materials,scenario === 'revision' ? 'Уточнить цену' : undefined);
      if (scenario === 'revision') assert.deepEqual(result.sections,doc.sections);
      else assert.ok(result.sections[0].content.includes(doc.facts.partyA) && result.sections[0].content.includes(doc.facts.partyB));
      if (scenario === 'personal') {
        const details = result.sections.find(s=>s.id==='details')!.content;
        assert.ok(details.includes('Исполнитель: ' + doc.facts.partyA + '\n' + doc.facts.detailsA));
        assert.ok(details.includes('Заказчик: ' + doc.facts.partyB + '\n' + doc.facts.detailsB));
      }
    });
    assert.equal(calls.providerCalls,2);
  }
});

test('Revision and audit retain role tokens even when NER merges each name with its full details', async () => {
  for (const custom of [false,true]) {
    const doc = document();
    const [partyA,partyB,detailsA,detailsB] = privateValues;
    doc.facts = {partyA,partyB,detailsA,detailsB};
    const joined = [partyB+'\n'+detailsB,partyA+'\n'+detailsA];
    const line = '\nПодпись: ____________________';
    const layout = 'Заказчик: '+joined[0]+line+'\n\nИсполнитель: '+joined[1]+line;
    const suffix = custom ? '\nСохранить особую строку' : '';
    doc.sections = [{id:'parties',title:'Стороны',content:partyA+' и '+partyB},
      {id:'subject',title:'Предмет',content:'Услуги'},{id:'details',title:'Подписи',content:layout+suffix}];
    const before = structuredClone(doc);
    const calls = await withGateway(({facts:f,expectedSections,candidateDraft})=>{
      const expected = 'Заказчик: '+f.partyB+'\n'+f.detailsB+line+'\n\nИсполнитель: '+f.partyA+'\n'+f.detailsA+line;
      for (const item of [expectedSections,candidateDraft?.sections]) {
        if (!item) continue;
        if (custom) {
          assert.ok(item[2].content.endsWith(suffix));
          assert.ok(!item[2].content.includes(f.detailsB));
        } else assert.equal(item[2].content,expected);
      }
      return completion({sections:expectedSections.map(s=>s.id==='details'?{...s,content:expected+suffix}:s),issues:[]});
    },async()=>{
      const result = await generate(runtime,doc,EMPTY_MATERIALS,'Сохранить остальные условия');
      assert.equal(result.sections[2].content,layout+suffix);
      assert.deepEqual(doc,before);
    },false,joined);
    assert.equal(calls.providerCalls,2);
  }
});

test('Missing, duplicate, displaced or swapped references abort before the next request', async () => {
  for (const scenario of ['missing','preamble','duplicate','swap','relocate','second','interview']) {
    const doc = document();
    doc.facts.partyB = 'Другой участник';
    doc.facts.detailsB = 'Реквизиты покупателя';
    if (scenario === 'preamble') doc.messages.push({id:'sign',role:'user',text:'Подписывать будем лично.',at:'2026-12-18'});
    const before = structuredClone(doc);
    const calls = await withGateway(({facts:f,expectedSections},_body,call) => {
      if (scenario === 'interview') return completion({reply:'Готово', facts:{partyA:f.partyB}, ready:false});
      if (scenario === 'preamble') assert.ok(expectedSections[0].content.includes(f.partyA));
      const parties = scenario === 'preamble' ? ['<…>', '<…>'] : scenario === 'swap' ? [f.partyB,f.partyA] : [f.partyA,f.partyB];
      const details = scenario === 'missing' ? [f.detailsB] : scenario === 'duplicate'
        ? [f.detailsB,f.detailsA,f.detailsA] : scenario === 'second' && call === 2
        ? [f.detailsA,f.detailsB] : [f.detailsB,f.detailsA];
      return completion({sections:expectedSections.map(s=>({...s,content:s.id==='parties'?parties.join(' / '):
        s.id==='details'?details.join(' / '):scenario==='relocate'?f.detailsB:s.content})),issues:[]});
    },async () => {
      await assert.rejects(scenario === 'interview' ? interview(runtime,doc,EMPTY_MATERIALS)
        : generate(runtime,doc,EMPTY_MATERIALS), (err:unknown) =>
        err instanceof PrivacyError && err.cause instanceof PrivacyError && err.cause.code === 'PII_ROLE_MISMATCH');
      assert.deepEqual(doc,before);
    });
    assert.equal(calls.providerCalls,scenario==='second'?2:1);
  }
});

test('Failure on the second detection pass prevents the second model call', async () => {
  const original = globalThis.fetch;
  let analyses = 0, calls = 0;
  const doc = makeContract('services', 'ai'), before = structuredClone(doc);
  globalThis.fetch = async (url, options) => {
    if (String(url) === runtime.PII_ANALYZER_URL) {
      if (++analyses === 2) throw new Error('detector failed with sensitive body');
      return Response.json({ profile: 'ru-contract-v2', offsetUnit: 'utf16', spans: [] });
    }
    calls++;
    const data = JSON.parse(JSON.parse(options?.body as string).messages[1].content);
    return completion({ sections: data.expectedSections, issues: [] });
  };
  try {
    await assert.rejects(() => generate(runtime, doc, EMPTY_MATERIALS), PrivacyError);
    assert.equal(calls, 1);
    assert.deepEqual(doc, before);
  } finally { globalThis.fetch = original; }
});
