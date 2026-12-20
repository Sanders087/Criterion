import test from 'node:test';
import assert from 'node:assert/strict';
import {bookable,conflicts,duration,gap,notice,horizon,localCalendar,validZone} from '../lib/criterion/schedule-rules.ts';

test('Consultation limits use elapsed UTC time, including the exact first and last minute',()=>{
  const now=Date.parse('2027-03-13T18:00:00Z');
  assert.equal(notice,86400000);
  assert.equal(horizon,14*86400000);
  assert.ok(bookable(now+notice,now));
  assert.ok(!bookable(now+notice,now+1));
  assert.ok(bookable(now+horizon,now));
  assert.ok(!bookable(now+horizon,now-1));
  assert.ok(!bookable(now+notice+1,now));
  assert.ok(!bookable(NaN,now));
  assert.equal(duration,3600000);
  assert.equal(gap,1800000);
  const event=[{start:now,end:now+duration}];
  for(const sign of [-1,1]){
    assert.ok(!conflicts(now+sign*5400000,event));
    assert.ok(conflicts(now+sign*5399999,event));
  }
  assert.ok(conflicts(now+duration,[{start:now-86400000,end:now+86400000}]));
});

test('Calendar simulator requires explicit local configuration and valid named time zones',()=>{
  for(const host of ['localhost:3000','127.0.0.1:8787','[::1]','criterion.test']){
    assert.ok(localCalendar('mock','http://'+host));
    assert.ok(!localCalendar(undefined,'https://'+host));
  }
  for(const url of ['https://criterion.andreyvitko.com','http://localhost.example.com','file://localhost','https://foo@localhost','',undefined])
    assert.ok(!localCalendar('mock',url));
  for(const zone of ['Asia/Bangkok','Europe/Moscow','Pacific/Auckland','UTC','America/New_York'])assert.ok(validZone(zone));
  for(const zone of ['','Nowhere/Here','+07:00','UTC\n','<UTC>'])assert.ok(!validZone(zone));
});
