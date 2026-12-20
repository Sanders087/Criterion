import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deadlineState,deadlineWarningMs,fulfillmentDueAt} from '../lib/criterion/deadlines.ts';

test('Two working days from payment use the Moscow date, skip weekends and preserve the time',()=>{
  const examples=[
    ['2026-12-17','2026-12-21'], // Thursday
    ['2026-12-18','2026-12-22'],
    ['2026-12-19','2026-12-22'],
    ['2026-12-20','2026-12-22'],
    ['2026-12-21','2026-12-23'],
    ['2026-12-30','2027-01-01'], // only weekends are excluded
    ['2028-02-25','2028-02-29'],
  ];
  for(const [from,to] of examples)for(const at of ['00:00:00.001','18:03:41.056','23:59:59.999']){
    const ms=(date:string)=>Date.parse(date+'T'+at+'+03:00');
    assert.equal(fulfillmentDueAt(ms(from)),ms(to),from+' '+at);
  }
  assert.throws(()=>fulfillmentDueAt(NaN),RangeError);
});
test('The last eight hours and overdue period are disjoint, including their boundaries',()=>{
  const due=123456789;
  assert.equal(deadlineWarningMs,28800000);
  assert.equal(deadlineState(due,due-deadlineWarningMs-1),'normal');
  assert.equal(deadlineState(due,due-deadlineWarningMs),'soon');
  assert.equal(deadlineState(due,due-1),'soon');
  assert.equal(deadlineState(due,due),'overdue');
  assert.equal(deadlineState(due,due+1),'overdue');
});
