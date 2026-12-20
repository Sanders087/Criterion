import test from 'node:test';
import assert from 'node:assert/strict';
import {thresholds,deadlineNotice,reminderDay} from '../lib/criterion/deadline-notices.ts';
import {fulfillmentDueAt,deadlineWarningMs} from '../lib/criterion/deadlines.ts';

const paid=Date.parse('2026-12-18T12:15:00Z'),due=fulfillmentDueAt(paid);
test('Deadline notices wait 24 real hours on weekends and coalesce elapsed windows',()=>{
  for(const [now,kinds] of [
    [paid-1,[]],[paid,[]],[paid+reminderDay-1,[]],[paid+reminderDay,['customer_day']],
    [due-deadlineWarningMs-1,['customer_day']],
    [due-deadlineWarningMs,['reviewer_soon','customer_soon']],
    [due-1,['reviewer_soon','customer_soon']],
    [due,['reviewer_overdue']],[due+reminderDay-1,['reviewer_overdue']],
    [due+reminderDay,[]],[Number.NaN,[]],
  ] as const)assert.deepEqual(thresholds(paid,due,now),kinds);
  assert.deepEqual(thresholds(due,paid,due),[]);
});

test('Deadline email only names an outstanding action and a fixed local date',()=>{
  const origin='https://criterion.test',id='private/order#';
  for(const kind of ['customer_day','customer_soon'] as const){
    assert.equal(deadlineNotice(origin,kind,id,due),undefined);
    for(const action of ['version','confirm','book','rebook'] as const){
      const mail=deadlineNotice(origin,kind,id,due,action)!;
      assert.match(mail.text,/15:15 МСК/);
      assert.ok(mail.text.endsWith(origin+'/documents'));
      assert.doesNotMatch(mail.text,/private|\?|#|token|payment/i);
    }
  }
  for(const kind of ['reviewer_soon','reviewer_overdue'] as const){
    const mail=deadlineNotice(origin,kind,id,due)!;
    assert.ok(mail.text.endsWith(origin+'/admin?tab=tasks&task='+encodeURIComponent(id)));
    assert.match(mail.text,/15:15 МСК.*19:15/);
  }
});
