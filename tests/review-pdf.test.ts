import assert from 'node:assert/strict';
import {test} from 'node:test';
import {reviewPdf} from '../lib/criterion/review-pdf.ts';
import {reviewMark} from '../lib/criterion/review-mark.ts';
import {docx} from '../lib/criterion/export.ts';

const sample={
  title:'Договор об обслуживании оборудования № 5',
  sections:[
    {id:'parties',title:'Стороны',content:'Исполнитель и Заказчик согласовали следующее.'},
    {id:'term',title:'Сроки и оплата',content:'Срок оказания услуг — до 20.12.2026. Сумма 45 000 рублей.\n'.repeat(65)},
    {id:'details',title:'Реквизиты',content:'Заказчик: ООО «Очень длинное название организации для проверки переноса строки»\nСчёт: '+ '1'.repeat(80)},
  ],
};
test('Review PDF embeds fonts and reserves room for one mark across page breaks; Word stays unmarked',async()=>{
  const mark=Buffer.from(reviewMark(true));
  const bytes=Buffer.from(await reviewPdf(sample,mark));
  const pdf=bytes.toString('latin1');
  assert.match(pdf,/^%PDF-1\.7/);
  assert.match(pdf,/%%EOF\s*$/);
  assert.match(pdf,/\/FontFile2/);
  const pages=pdf.match(/\/Type \/Page\b/g)?.length??0;
  assert.ok(pages>=2);
  assert.equal(pdf.match(/\/SMask \d+ 0 R/g)?.length,1);
  assert.ok(!bytes.includes(mark));
  const plain=Buffer.from(await reviewPdf(sample)).toString('latin1');
  assert.equal(plain.match(/\/Type \/Page\b/g)?.length,pages);
  assert.doesNotMatch(plain,/\/Subtype \/Image/);
  const word=Buffer.from(docx({...sample,facts:{}}));
  assert.ok(!word.includes(mark));
  assert.doesNotMatch(word.toString('utf8'),/word\/media\/|<w:drawing/);
  assert.ok(word.includes(sample.title)&&word.includes('45 000 рублей'));
});

test('Unsupported glyphs or an overlong document cannot be silently lost on export',async()=>{
  await assert.rejects(reviewPdf({...sample,title:'Текст \u{1f600}'}),/REVIEW_PDF_UNSUPPORTED_GLYPH/);
  await assert.rejects(reviewPdf({...sample,title:'а'.repeat(200001)}),/REVIEW_PDF_LIMIT/);
});
