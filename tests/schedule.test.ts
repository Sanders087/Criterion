import test from 'node:test';
import assert from 'node:assert/strict';
import {changeText,simulateNotice} from '../lib/criterion/consultation-notices.ts';
import {appointmentRights,bookable,changeRights,conflicts,duration,gap,notice,horizon,localCalendar,validZone} from '../lib/criterion/schedule-rules.ts';
import {bangkokDate,dayMs,intervalStarts,recurringStarts,validException,weeklyValid} from '../lib/criterion/availability.ts';

test('Bangkok intervals yield complete meetings with a 30-minute break and no phantom dates',()=>{
  const date='2027-01-04';
  const first=Date.parse('2027-01-04T03:00:00Z');
  assert.deepEqual(intervalStarts(date,'10:00','12:30'),[first,first+duration+gap]);
  assert.deepEqual(intervalStarts(date,'10:00','12:29'),[first]);
  assert.deepEqual(intervalStarts(date,'23:00','24:00'),[Date.parse('2027-01-04T16:00:00Z')]);
  assert.equal(bangkokDate(first-10*duration),'2027-01-04');
  assert.equal(bangkokDate(first-10*duration-1),'2027-01-03');
  for(const [from,to] of [['22:00','00:30'],['25:30','23:30'],['1:00','10:00'],['10:00','10:59']])
    assert.deepEqual(intervalStarts(date,from,to),[]);
  for(const bad of ['2027-02-29','2027-04-31','2027-4-1','2027-13-01','2027-01-04T00:00']){
    assert.deepEqual(intervalStarts(bad,'10:00','11:00'),[]);
    assert.equal(validException(bad,first),false);
  }
  assert.equal(validException(date,first),true);
  assert.equal(validException(bangkokDate(first+365*dayMs),first),true);
  assert.equal(validException(bangkokDate(first+366*dayMs),first),false);
  assert.equal(validException(bangkokDate(first-dayMs),first),false);
});

test('The weekly window rolls without manual edits and enforces the break even across midnight',()=>{
  const monday={day:1,from:'10:00',to:'11:00'};
  const first=Date.parse('2027-01-04T10:00:00+07:00');
  assert.deepEqual(recurringStarts([monday],first-notice),[first,first+7*dayMs]);
  assert.deepEqual(recurringStarts([monday],first-notice+1),[first+7*dayMs]);
  assert.deepEqual(recurringStarts([monday],first),[first+7*dayMs,first+14*dayMs]);
  assert.equal(weeklyValid([]),true);
  assert.equal(weeklyValid([monday,monday]),false);
  assert.equal(weeklyValid([monday,{day:1,from:'11:29',to:'12:30'}]),false);
  assert.equal(weeklyValid([{day:1,from:'11:30',to:'12:30'},monday]),true);
  assert.equal(weeklyValid([{day:1,from:'09:00',to:'11:00'},monday]),false);
  assert.equal(weeklyValid([{day:7,from:'23:00',to:'24:00'},{day:1,from:'00:29',to:'01:29'}]),false);
  assert.equal(weeklyValid([{day:7,from:'23:00',to:'24:00'},{day:1,from:'00:30',to:'01:30'}]),true);
});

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

test('The customer can change the booking up to and including 24 hours before the start',()=>{
  const now=Date.parse('2027-01-03T11:00:00Z');
  assert.deepEqual(changeRights('scheduled',now+notice,now,false),{canReschedule:true,canCancel:true});
  assert.deepEqual(changeRights('scheduled',now+notice-1,now,false),{canReschedule:false,canCancel:false});
  assert.deepEqual(changeRights('scheduled',now+notice-60000,now,true),{canReschedule:true,canCancel:false});
  for(const status of ['completed','pending','cancelled'])
    assert.deepEqual(changeRights(status,now+notice,now,true),{canReschedule:false,canCancel:false});
});

test('Moving across midnight sends both dates in the original zone with a stable delivery key',async()=>{
  const job={orderId:crypto.randomUUID(),requestId:crypto.randomUUID(),email:'mock@example.test',
    previous:Date.parse('2027-01-03T20:30:00Z'),next:Date.parse('2027-01-03T21:30:00Z'),zone:'Europe/Moscow'};
  const calls:{body:string;key:string|null}[]=[];
  const transport:typeof fetch=async (_url,options)=>{
    calls.push({body:String(options?.body),key:new Headers(options?.headers).get('idempotency-key')});
    return calls.length===1?new Response(null,{status:503}):Response.json({id:crypto.randomUUID()});
  };
  await assert.rejects(simulateNotice(job,transport));
  await simulateNotice(job,transport);
  assert.deepEqual(calls[0],calls[1]);
  assert.ok(calls[0].key?.includes(job.requestId));
  const mail=JSON.parse(calls[0].body);
  assert.deepEqual(mail.to,[job.email]);
  assert.match(mail.text,/03 января.*23:30.*04 января.*00:30.*Europe\/Moscow/);
  assert.ok(!mail.text.includes(job.orderId)&&!mail.text.includes(job.email));
  assert.equal(mail.attachments,undefined);
  assert.equal(await simulateNotice(job),await simulateNotice(job));
  assert.match(changeText(job.previous,null,job.zone),/отменена/);
});

test('Only the reviewer can mark a no-show, starting at minute 15, with one successful free move',()=>{
  const start=Date.parse('2027-01-03T23:50:00Z');
  const at=(minutes:number,reviewer=true)=>appointmentRights('scheduled',start,start+minutes*60_000,reviewer,0);
  assert.equal(at(14).canMarkNoShow,false);
  assert.equal(appointmentRights('scheduled',start,start+899999,true,0).canMarkNoShow,false);
  assert.equal(at(15).canMarkNoShow,true);
  assert.equal(at(15,false).canMarkNoShow,false);
  for(const status of ['completed','pending','cancelled','no_show','manual_review'])
    assert.equal(appointmentRights(status,start,start+3600000,true,1).canMarkNoShow,false);
  for(const reviewer of [false,true]){
    const first=appointmentRights('no_show',start,start+900000,reviewer,1);
    assert.ok(first.canReschedule&&first.freeRescheduleAvailable&&!first.canCancel);
    const second=appointmentRights('manual_review',start,start+900000,reviewer,2);
    assert.equal(second.canReschedule,reviewer);
    assert.ok(!second.freeRescheduleAvailable&&!second.canCancel);
    assert.equal(appointmentRights('scheduled',start,start+900000,reviewer,1).freeRescheduleAvailable,false);
  }
});
