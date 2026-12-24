import test from 'node:test';
import assert from 'node:assert/strict';
import {syncGoogleEvent,type CalendarTask} from '../lib/criterion/google-sync.ts';
import {duration,gap} from '../lib/criterion/schedule-rules.ts';
import type {GoogleEvent} from '../lib/criterion/google-calendar.ts';

const start=Math.ceil(Date.now()/60_000)*60_000+48*duration;
const task:CalendarTask={eventId:'a'.repeat(32),action:'create',start,target:null,meetRequest:'b'.repeat(32),sent:false};
const meet='https://meet.google.com/abc-defg-hij';
const event:GoogleEvent={id:task.eventId,start,end:start+duration,etag:'"v1"',owned:true,meet:'pending',url:null,meetRequest:task.meetRequest};
function fixture(initial:GoogleEvent|null=null){
  let remote=initial;
  const calls:string[]=[];
  const api={
    async get(){return remote;},
    async busy():Promise<{start:number;end:number}[]>{return [];},
    async insert(){calls.push('insert');remote=event;throw Error('response lost');},
    async move(){calls.push('move');remote={...event,start:start+4*duration,end:start+5*duration};throw Error('timeout');},
    async retryMeet(){calls.push('retry');remote={...event,meet:'ready',url:meet};},
    async remove(){calls.push('delete');remote=null;throw Error('timeout');},
  };
  return {api,calls};
}

test('A lost write response is reconciled by reading the original event, once for each mutation',async()=>{
  const {api,calls}=fixture();
  const next=start+4*duration;
  for(const [operation,status] of [[task,'confirmed'],[{...task,action:'move',target:next},'confirmed'],
      [{...task,action:'cancel',start:next},'cancelled']] as const){
    assert.equal((await syncGoogleEvent(api,operation,()=>true)).status,'unknown');
    assert.equal((await syncGoogleEvent(api,{...operation,sent:true},()=>false)).status,status);
  }
  assert.deepEqual(calls,['insert','move','delete']);
});
test('Stale permission, adjacent busy time, vanished events and manual changes block calendar writes',async()=>{
  const {api,calls}=fixture();
  assert.equal((await syncGoogleEvent(api,task,()=>false)).status,'unknown');
  api.busy=async()=>[{start:start-gap,end:start-gap+1}];
  assert.equal((await syncGoogleEvent(api,task,()=>true)).status,'busy');
  assert.equal((await syncGoogleEvent(api,{...task,sent:true},()=>true)).status,'conflict');
  assert.equal((await syncGoogleEvent(api,{...task,action:'check'},()=>true)).status,'conflict');
  api.busy=async()=>{throw Error('calendar disconnected');};
  assert.equal((await syncGoogleEvent(api,{...task,action:'refund'},()=>true)).status,'unknown');
  assert.equal(calls.length,0);
  for(const row of [{...event,id:'c'.repeat(32)},{...event,owned:false},{...event,end:start+2*duration}]){
    const fixture2=fixture(row);
    for(const action of ['cancel','check','refund','move','create'] as const)
      assert.equal((await syncGoogleEvent(fixture2.api,{...task,action,target:start+2*duration},()=>true)).status,'conflict');
    assert.equal(fixture2.calls.length,0);
  }
});
test('Missing createRequest preserves only a known room on a move or later check',async()=>{
  const other='https://meet.google.com/zzz-zzzz-zzz';
  const missing={...event,meet:'failed' as const,meetRequest:null,unverifiedRoom:meet};
  const check={...task,action:'check' as const,previouslyVerified:(url:string)=>url===meet};
  const run=(input:CalendarTask,ev:GoogleEvent=missing)=>syncGoogleEvent(fixture(ev).api,input,()=>false);
  const ready={status:'confirmed',meet:'ready',url:meet};
  const failed={status:'confirmed',meet:'failed',url:null};
  assert.deepEqual(await run(check),ready);
  assert.deepEqual(await run({...check,action:'move',target:start,start:start-4*duration}),ready);
  assert.deepEqual(await run({...check,action:'create'}),failed);
  assert.deepEqual(await run({...check,previouslyVerified:undefined}),failed);
  assert.deepEqual(await run(check,{...missing,unverifiedRoom:other}),failed);
  assert.deepEqual(await run(check,{...missing,meetRequest:'c'.repeat(32)}),failed);
  assert.equal((await run(check,{...missing,owned:false})).status,'conflict');
});

test('Only a matching conference request on the same event exposes Meet. Other methods never do',async()=>{
  const {api,calls}=fixture({...event,meetRequest:'c'.repeat(32),meet:'ready',url:meet});
  const run=(input:CalendarTask)=>syncGoogleEvent(api,input,()=>true);
  assert.deepEqual(await run(task),{status:'confirmed',meet:'failed',url:null});
  assert.deepEqual(await run({...task,meetRequest:null}),{status:'confirmed',meet:'none',url:null});
  const retry={...task,action:'meet'} as const;
  assert.deepEqual(await run(retry),{status:'confirmed',meet:'ready',url:meet});
  assert.deepEqual(await run(retry),{status:'confirmed',meet:'ready',url:meet});
  assert.deepEqual(calls,['retry']);
});
