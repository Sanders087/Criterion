import assert from 'node:assert/strict';
import test from 'node:test';
import { appointmentInstant, appointmentWallTime } from '../lib/criterion/appointment-time.ts';

test('appointment input and display agree across date boundaries and fractional offsets', () => {
  const expected='2027-01-15T21:15:00.000Z';
  for (const [zone,local] of [['Europe/Moscow','2027-01-16T00:15'],['Asia/Kathmandu','2027-01-16T03:00'],['UTC','2027-01-15T21:15']]) {
    assert.equal(appointmentInstant(local,zone),expected);
    assert.equal(appointmentWallTime(Date.parse(expected),zone),local);
  }
});
test('appointment input rejects invalid dates, DST gaps and repeated clock hours', () => {
  assert.throws(()=>appointmentInstant('2027-02-31T12:00','UTC'),/дату/);
  assert.throws(()=>appointmentInstant('2027-03-28T02:30','Europe/Berlin'),/пропускается/);
  assert.throws(()=>appointmentInstant('2027-10-31T02:30','Europe/Berlin'),/повторяется/);
  assert.equal(appointmentInstant('2027-10-31T03:30','Europe/Berlin'),'2027-10-31T02:30:00.000Z');
});
