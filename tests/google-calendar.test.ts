import test from 'node:test';
import assert from 'node:assert/strict';
import {googleCalendar,googleConfig} from '../lib/criterion/google-calendar.ts';

const source={
  GOOGLE_CALENDAR_CLIENT_ID:'synthetic-client',
  GOOGLE_CALENDAR_CLIENT_SECRET:'fake-client-secret',
  GOOGLE_CALENDAR_REFRESH_TOKEN:'fake-refresh/+=',
  GOOGLE_CALENDAR_ID:'schedule+private@example.test',
  GOOGLE_CALENDAR_BUSY_IDS:'team#1@example.test',
};
const config=googleConfig(source)!;
const token='https://oauth2.googleapis.com/token';
const api='https://www.googleapis.com/calendar/v3';
const events=api+'/calendars/'+encodeURIComponent(config.calendarId)+'/events';
const id='badc0ffe'.repeat(4),request='e'.repeat(32),etag='"test"';
const start=Date.parse('2029-01-21T11:30:00Z'),end=start+3_600_000;
const times={start:{dateTime:new Date(start).toISOString()},end:{dateTime:new Date(end).toISOString()}};
const event={id,status:'confirmed',etag,...times,extendedProperties:{private:{criterionEvent:id}}};
const link='https://meet.google.com/abc-defg-hij';
const conference={
  createRequest:{requestId:request,status:{statusCode:'success'}},
  conferenceSolution:{key:{type:'hangoutsMeet'}},
  entryPoints:[{entryPointType:'phone',uri:'tel:000'},{entryPointType:'video',uri:link}],
};
const calendars={
  [config.calendarId]:{busy:[{start:'2029-01-21T18:30:00+07:00',end:'2029-01-21T19:30:00+07:00'}]},
  [config.busyIds[0]]:{busy:[]},
};
const okToken=()=>Response.json({token_type:'Bearer',expires_in:3600,access_token:'test-access'});
const failed={name:'Error',message:'GOOGLE_CALENDAR_UNAVAILABLE'};

function harness(handler:(url:URL,options:RequestInit)=>Response=()=>new Response(null,{status:204})){
  const calls:{url:URL;options:RequestInit}[]=[];
  const calendar=googleCalendar(config,async(input,options={})=>{
    const url=new URL(String(input));
    calls.push({url,options});
    return url.href===token?okToken():handler(url,options);
  });
  return {calendar,calls};
}

test('Calendar uses an explicit destination and at most 50 deduplicated free/busy IDs',()=>{
  assert.equal(googleConfig({}),null);
  for(const key of Object.keys(source).filter(k=>k!=='GOOGLE_CALENDAR_BUSY_IDS'))
    assert.equal(googleConfig({...source,[key]:' '}),null);
  for(const bad of ['primary','PRIMARY','..','__proto__','bad/id','test?x','a\r\nb']){
    assert.equal(googleConfig({...source,GOOGLE_CALENDAR_ID:bad}),null);
    assert.equal(googleConfig({...source,GOOGLE_CALENDAR_BUSY_IDS:'other,'+bad}),null);
  }
  assert.deepEqual(googleConfig({...source,GOOGLE_CALENDAR_BUSY_IDS:
    [config.calendarId,...config.busyIds,...config.busyIds].join(', ')}),config);
  const extra=Array.from({length:50},(_,i)=>'busy-'+i+'@example.test');
  assert.equal(googleConfig({...source,GOOGLE_CALENDAR_BUSY_IDS:extra.join(',')}),null);
  assert.equal(googleConfig({...source,GOOGLE_CALENDAR_BUSY_IDS:extra.slice(1).join(',')})?.busyIds.length,49);
});

test('Calendar refresh is shared and the provider sees only the configured calendars and requested time range',async()=>{
  const {calendar,calls}=harness(()=>Response.json({calendars}));
  const intervals=await Promise.all([calendar.busy(start,end),calendar.busy(start,end)]);
  assert.deepEqual(intervals,[[{start,end}],[{start,end}]]);
  assert.equal(calls.length,3);
  const [{url,options},...queries]=calls;
  assert.equal(url.href,token);
  assert.equal(options.method,'POST');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(options.body))),{
    client_id:config.clientId,client_secret:config.clientSecret,refresh_token:config.refreshToken,grant_type:'refresh_token',
  });
  for(const call of calls){
    assert.equal(call.options.redirect,'error');
    assert.equal(call.options.cache,'no-store');
    assert.ok(call.options.signal instanceof AbortSignal);
  }
  for(const call of queries){
    assert.equal(call.url.href,api+'/freeBusy');
    assert.equal(new Headers(call.options.headers).get('authorization'),'Bearer test-access');
    assert.deepEqual(JSON.parse(String(call.options.body)),{
      timeMin:times.start.dateTime,timeMax:times.end.dateTime,items:[config.calendarId,...config.busyIds].map(id=>({id})),
    });
  }
});

test('Any missing, partial or malformed free/busy answer blocks the schedule',async()=>{
  for(const data of [
    {},{calendars:{}},{calendars,timeMax:times.start.dateTime},{calendars,timeMin:times.end.dateTime},
    ...[{busy:[],errors:[{reason:'notFound'}]},{busy:[{start:times.end.dateTime,end:times.start.dateTime}]},
      {busy:[{start:'2029-01-21T11:30:00',end:times.end.dateTime}]},
      {busy:null},{}].map(row=>({calendars:{...calendars,[config.busyIds[0]]:row}})),
  ])await assert.rejects(harness(()=>Response.json(data)).calendar.busy(start,end),failed);
});

test('Only opaque identifiers, a neutral title and UTC times enter a new event. Meet is opt-in per method',async()=>{
  const {calendar,calls}=harness();
  await calendar.insert(id,start,request);
  await calendar.insert('f'.repeat(32),start,null);
  assert.equal(calls.length,3);
  for(const {url,options} of calls.slice(1)){
    assert.equal(url.origin+url.pathname,events);
    assert.equal(options.method,'POST');
    assert.equal(url.searchParams.get('sendUpdates'),'none');
    assert.equal(url.searchParams.get('conferenceDataVersion'),'1');
  }
  const common={summary:'Консультация',visibility:'private',...times};
  assert.deepEqual(JSON.parse(String(calls[1].options.body)),{
    ...common,id,extendedProperties:event.extendedProperties,
    conferenceData:{createRequest:{requestId:request,conferenceSolutionKey:{type:'hangoutsMeet'}}},
  });
  const alternateId='f'.repeat(32);
  assert.deepEqual(JSON.parse(String(calls[2].options.body)),{
    ...common,id:alternateId,extendedProperties:{private:{criterionEvent:alternateId}},
  });
});

test('Reschedule, new conference and cancellation use conditional writes on the same event',async()=>{
  const {calendar,calls}=harness();
  await calendar.move(id,etag,start);
  await calendar.retryMeet(id,etag,request);
  await calendar.remove(id,etag);
  assert.equal(calls.length,4);
  for(const {url,options} of calls.slice(1)){
    assert.equal(url.origin+url.pathname,events+'/'+id);
    assert.equal(new Headers(options.headers).get('if-match'),etag);
    assert.equal(url.searchParams.get('sendUpdates'),'none');
    if(options.method==='PATCH')assert.equal(url.searchParams.get('conferenceDataVersion'),'1');
  }
  assert.deepEqual(calls.slice(1).map(call=>call.options.method),['PATCH','PATCH','DELETE']);
  assert.deepEqual(JSON.parse(String(calls[1].options.body)),times);
  assert.deepEqual(JSON.parse(String(calls[2].options.body)),{
    conferenceData:{createRequest:{requestId:request,conferenceSolutionKey:{type:'hangoutsMeet'}}},
  });
  assert.equal(calls[3].options.body,undefined);
  await assert.rejects(harness(()=>new Response(null,{status:412})).calendar.move(id,etag,start),failed);
});

test('Reads distinguish missing, foreign, pending, valid and failed Google conferences',async()=>{
  const read=(body:unknown)=>harness(()=>Response.json(body)).calendar.get(id);
  for(const status of [404,410])assert.equal(await harness(()=>new Response(null,{status})).calendar.get(id),null);
  assert.equal(await read({id,status:'cancelled'}),null);
  assert.deepEqual(await read(event),{id,start,end,etag,owned:true,meet:'none',meetRequest:null,url:null});
  const ready={...event,conferenceData:conference};
  assert.deepEqual(await read(ready),{id,start,end,etag,owned:true,meet:'ready',meetRequest:request,url:link});
  const foreign=await read({...ready,extendedProperties:{private:{criterionEvent:request}}});
  assert.equal(foreign?.owned,false);
  assert.equal(foreign.url,null);
  for(const statusCode of ['pending','failure']){
    const result=await read({...ready,conferenceData:{...conference,createRequest:{requestId:request,status:{statusCode}}}});
    assert.equal(result?.meet,statusCode==='pending'?'pending':'failed');
    assert.equal(result.url,null);
  }
  for(const uri of [link+'?authuser=1',link+'/next',link+'#code','https://meet.google.com.example.test/abc-defg-hij',
    'http://meet.google.com/abc-defg-hij','https://meet.google.com/abc-defg-hij/../other']){
    const result=await read({...ready,conferenceData:{...conference,entryPoints:[{entryPointType:'video',uri}]}});
    assert.equal(result?.meet,'failed');
    assert.equal(result.url,null);
  }
  for(const data of [null,{}, {...event,id:request}, {...event,etag:'*'}, {...event,start:event.end}])
    await assert.rejects(read(data),failed);
});

test('Time updates can leave an unverified Meet room but never authorize it from the URL alone',async()=>{
  const {createRequest,...room}=conference;
  const read=(data:unknown,hangoutLink=link)=>harness(()=>Response.json({...event,conferenceData:data,hangoutLink})).calendar.get(id);
  const retained=await read(room);
  assert.equal(retained?.unverifiedRoom,link);
  assert.equal(retained?.url,null);
  assert.equal(retained?.meetRequest,null);
  assert.equal(retained?.meet,'failed');
  for(const invalid of [
    {...room,createRequest:{...createRequest,requestId:'malformed'}},
    {...room,conferenceSolution:{key:{type:'other'}}},
    {...room,entryPoints:[...room.entryPoints,{entryPointType:'video',uri:link}]},
  ])assert.equal((await read(invalid))?.unverifiedRoom,undefined);
  assert.equal((await read(room,'https://meet.google.com/zzz-zzzz-zzz'))?.unverifiedRoom,undefined);
});

test('Foreign IDs and invalid conditional writes are rejected before any OAuth or calendar request',async()=>{
  const {calendar,calls}=harness();
  await assert.rejects(calendar.get('../events/other'),failed);
  await assert.rejects(calendar.insert(id,start,'invalid'),failed);
  await assert.rejects(calendar.move(id,'*',start),failed);
  await assert.rejects(calendar.remove(id,'tag\r\nInjected: true'),failed);
  await assert.rejects(calendar.retryMeet(id,etag,'invalid'),failed);
  assert.equal(calls.length,0);
});

test('Revocation invalidates the access token without automatically replaying a write',async()=>{
  const {calendar,calls}=harness(()=>new Response(null,{status:401}));
  await assert.rejects(calendar.remove(id,etag),failed);
  await assert.rejects(calendar.get(id),failed);
  assert.deepEqual(calls.map(c=>c.options.method),['POST','DELETE','POST','GET']);
});

test('OAuth, transport and invalid event responses never expose tokens or upstream details',async()=>{
  for(const make of [()=>{throw new Error('test-access '+config.refreshToken);},
    ()=>new Response(config.clientSecret,{status:403}),()=>new Response(config.refreshToken),
    ()=>new Response('x'.repeat(65_537)),()=>Response.json({access_token:'unsafe\n',expires_in:3600})]){
    const oauth=googleCalendar(config,async()=>make());
    const api=harness(make).calendar;
    for(const calendar of [oauth,api]){
      await assert.rejects(calendar.get(id),err=>{
        assert.ok(err instanceof Error);
        assert.equal(err.message,failed.message);
        assert.ok(!('cause' in err));
        return true;
      });
    }
  }
});
