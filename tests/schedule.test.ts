import test from 'node:test';
import assert from 'node:assert/strict';
import {changeText,simulateNotice} from '../lib/criterion/consultation-notices.ts';
import {appointmentRights,bookable,changeRights,conflicts,duration,gap,notice,horizon,localCalendar,validZone} from '../lib/criterion/schedule-rules.ts';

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
