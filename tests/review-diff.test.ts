import {test} from 'node:test';
import assert from 'node:assert/strict';
import {changedClauses,sameReviewText,textChanges} from '../lib/criterion/review-diff.ts';

test('Review comparison highlights disjoint changes and reproduces both exact versions',()=>{
  const text='Цена 100 ₽. Приёмка в течение 5 дней.';
  const after='Цена 120 ₽. Приёмка в течение 7 дней.';
  const parts=textChanges(text,after);
  assert.deepEqual(parts.filter(p=>p.kind!=='same').map(p=>p.text),['100','120','5','7']);
  for(const [a,b] of [[text,after],['','1'],['2',''],['☀️  Тест  \n','🌙 Тест\n\n'],['🐾','🐾'],
    ['а '.repeat(8000),'б '.repeat(8000)],['Приложение 1  — «Текст»','Приложение 2 — «Текст».']]){
    const chunks=textChanges(a,b);
    assert.equal(chunks.filter(p=>p.kind!=='insert').map(p=>p.text).join(''),a);
    assert.equal(chunks.filter(p=>p.kind!=='delete').map(p=>p.text).join(''),b);
  }
});
test('Review comparison aligns by section id and reports changed headings, order and deletions',()=>{
  const first={id:'a',title:'Цена',content:'100'},second={id:'b',title:'Приёмка',content:'5 дней'};
  const old={title:'Договор',sections:[first,second]};
  assert.deepEqual(changedClauses(old,old),[]);
  assert.ok(sameReviewText(old,{...old,sections:[first,{...second,content:' 5   дней\n'}]}));
  assert.ok(!sameReviewText(old,{...old,sections:[first,{...second,content:'7 дней'}]}));
  const changes=changedClauses(old,{title:'Новый договор',sections:[{...second,title:'Сдача'}]});
  assert.deepEqual(changes.map(c=>c.label),['Название договора','Порядок раздела «Сдача»','Заголовок раздела 1','Удалён раздел 1']);
  assert.ok(changes.some(c=>c.previous.includes('100')));
});
