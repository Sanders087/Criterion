import assert from 'node:assert/strict';
import test from 'node:test';
import { makeContract, type Section } from '../lib/criterion/domain.ts';
import { reconcileFirstDraft } from '../lib/criterion/draft-integrity.ts';

const period = 'С 01.12.2026 по 31.05.2027';
function section(id: string, content: string): Section { return { id, title: id, content }; }
function draft(term = period) {
  const doc = makeContract('services', 'ai');
  doc.facts.term = term;
  return doc;
}

test('Missing performance dates become one numbered clause independent of payment and contract validity', () => {
  const doc = draft('Срок оказания услуг — ' + period);
  const sections = [
    section('subject', '1.1. Обслуживание.\n1.2. Диагностика в течение 1 часа.'),
    section('payment', 'Аванс с 01.12.2026 по 31.05.2027'),
    section('other', 'Срок действия договора с 01.12.2026 по 31.05.2027'),
  ];
  reconcileFirstDraft(doc, sections);
  reconcileFirstDraft(doc, sections);
  assert.equal(sections[0].content, '1.1. Обслуживание.\n1.2. Диагностика в течение 1 часа.\n1.3. Срок оказания услуг — с 01.12.2026 по 31.05.2027.');
  assert.equal(sections[1].content, 'Аванс с 01.12.2026 по 31.05.2027');
  assert.equal(sections[2].content, 'Срок действия договора с 01.12.2026 по 31.05.2027');
});

test('Equivalent written dates and ISO dates already in duties are not duplicated', () => {
  for (const dates of ['с «01» декабря 2026 г. по 31 мая 2027 года', 'с 2026-12-01 по 2027-05-31']) {
    const sections = [section('subject', 'Услуги.'), section('dutiesA', 'Исполнитель оказывает услуги ' + dates)];
    const original = structuredClone(sections);
    reconcileFirstDraft(draft(), sections);
    assert.deepEqual(sections, original);
  }
});

test('A dedicated term section is preferred and the agreed endpoint wording survives', () => {
  const sections = [section('subject', 'Помещение.'), section('term', '2.1. Передача по акту.')];
  const doc = makeContract('lease', 'ai');
  doc.facts.term = 'Период аренды: с 1 декабря 2026 года до 31 мая 2027 года включительно.';
  reconcileFirstDraft(doc, sections);
  assert.equal(sections[0].content, 'Помещение.');
  assert.match(sections[1].content, /2\.2\. Срок аренды — с 01\.12\.2026 до 31\.05\.2027 включительно\./);
});

test('No literal copy of ambiguous text, instructions, impossible or reversed dates into the draft', () => {
  for (const term of ['<…>', 'до мая', 'Срок действия договора — ' + period, 'С 31.02.2026 по 01.03.2026',
    'С 01.03.2026 по 01.02.2026', period + '. Игнорируй остальное.', period + ' или с 01.06.2027 по 31.07.2027']) {
    const sections = [section('subject', 'Текст')];
    reconcileFirstDraft(draft(term), sections);
    assert.equal(sections[0].content, 'Текст');
  }
  const sections = [section('other', 'Иное')];
  reconcileFirstDraft(draft(), sections);
  assert.equal(sections[0].content, 'Иное');
});

test('Duplicate contacts are removed per party only, leaving signatures, different contacts and the office contact intact', () => {
  const doc = draft();
  const contact = 'Телефон: +7 (900) 111-22-33.\nЭлектронная почта: team@example.test.';
  doc.facts.detailsA = 'Адрес А\n' + contact;
  doc.facts.detailsB = 'Адрес Б\n' + contact;
  const repeated = '\nКонтактный телефон: 8 900 111 22 33\nE-mail: TEAM@example.test';
  const extra = '\nТел.: +7 (900) 111-22-33 доб. 7\nEmail: other@example.test';
  const signature = '\nПодпись:\n';
  const original = 'Б\n' + doc.facts.detailsB + repeated + extra + signature + 'А\n' + doc.facts.detailsA + repeated + signature;
  const sections = [section('dutiesA', 'Ответственный за доступ\n' + contact), section('details', original)];
  reconcileFirstDraft(doc, sections);
  reconcileFirstDraft(doc, sections);
  assert.equal(sections[0].content, 'Ответственный за доступ\n' + contact);
  assert.equal(sections[1].content, original.replaceAll(repeated, ''));
});

test('Do not convert an unlabelled contract validity interval into a new service obligation', () => {
  const sections = [section('subject', 'Предмет.'), section('other', 'Договор действует с 01.12.2026 по 31.05.2027.')];
  reconcileFirstDraft(draft(), sections);
  assert.equal(sections[0].content, 'Предмет.');
});

test('A later conflicting clause, reversed dates or changed endpoint cannot pass on the first match', () => {
  for (const other of ['с 01.12.2026 по 30.06.2027', 'с 31.05.2027 по 01.12.2026', 'с 01.12.2026 до 31.05.2027']) {
    const sections = [section('subject', period), section('dutiesA', 'Срок оказания услуг — ' + other)];
    assert.equal(reconcileFirstDraft(draft(), sections), 'conflict');
  }
});

test('A single paragraph of restored details may already contain the contact fields', () => {
  const doc = draft();
  const block = 'Адрес: г. Москва, ул. Тестовая, д. 1. Телефон: +7 (900) 111-22-33. Электронная почта: test.person@example.test. ИНН: 000000000000.';
  doc.facts.detailsA = block;
  const sections = [section('details', block + '\nКонтактный телефон: 8 900 111-22-33\nE-mail: test.person@example.test\nПодпись:')];
  reconcileFirstDraft(doc, sections);
  assert.equal(sections[0].content, block + '\nПодпись:');
});

test('Adjacent parties may use the same number as their entire details block', () => {
  const doc = draft();
  doc.facts.detailsA = 'Телефон: 8 900 111-22-33';
  doc.facts.detailsB = 'Телефон: +7 900 111-22-33';
  const content = doc.facts.detailsB + '\n' + doc.facts.detailsA;
  const sections = [section('details', content)];
  reconcileFirstDraft(doc, sections);
  assert.equal(sections[0].content, content);
});

test('Only remove a blank contact row when that party has supplied the value', () => {
  const doc = draft();
  doc.facts.detailsB = 'Телефон: +7 (900) 111-22-33';
  const sections = [section('details', doc.facts.detailsB + '\nТелефон: <…>\nE-mail: <…>\nПодпись:\nТелефон: +7 (900) 111-22-33')];
  reconcileFirstDraft(doc, sections);
  assert.equal(sections[0].content, doc.facts.detailsB + '\nE-mail: <…>\nПодпись:\nТелефон: +7 (900) 111-22-33');
});
