import assert from 'node:assert/strict';
import {test} from 'node:test';
import {crc32,deflateSync,inflateSync} from 'node:zlib';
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

// Use a small, synthetic RGBA fixture. Never copy real artwork into tests.
function rowPng() {
  function chunk(name:string,data=Buffer.alloc(0)){
    const body=Buffer.concat([Buffer.from(name),data]);
    const result=Buffer.alloc(body.length+8);
    result.writeUInt32BE(data.length);
    body.copy(result,4);
    result.writeUInt32BE(crc32(body),body.length+4);
    return result;
  }
  const header=Buffer.alloc(13);
  header.writeUInt32BE(17);
  header.writeUInt32BE(4,4);
  header.set([8,6],8);
  const pixels=Buffer.alloc(4*(1+17*4));
  pixels[4]=pixels[68]=255;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels)),chunk('IEND')]);
}

function placements(bytes:Uint8Array) {
  return [...Buffer.from(bytes).toString('latin1').matchAll(/\/Filter \/FlateDecode\s*>>\nstream\n([\s\S]*?)\nendstream/g)].flatMap(match=>{
    const stream=inflateSync(Buffer.from(match[1],'latin1')).toString('latin1');
    return [...stream.matchAll(/([\d.]+) 0 0 -([\d.]+) ([\d.]+) ([\d.]+) cm\n\/I\d+ Do/g)]
      .map(row=>row.slice(1).map(Number));
  });
}

test('A complete review row fills the text width once, while a compact mark stays on the right',async()=>{
  const full=placements(await reviewPdf(sample,rowPng()));
  assert.equal(full.length,1);
  const [[width,height,left,bottom]]=full;
  assert.equal(left,62);
  assert.ok(Math.abs(width-471.28)<0.01);
  assert.ok(Math.abs(width/height-17/4)<0.001);
  assert.ok(bottom<=842-68);
  const compact=placements(await reviewPdf(sample,reviewMark(true)));
  assert.equal(compact.length,1);
  assert.ok(compact[0][0]<=205&&compact[0][2]>left);
  assert.deepEqual(placements(await reviewPdf(sample)),[]);
});
