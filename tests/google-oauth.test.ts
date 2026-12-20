import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,mkdtemp,unlink,rmdir,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {authorizeCalendar,saveCalendarEnv} from '../scripts/google-calendar-oauth.mjs';

const client={client_id:'test.apps.googleusercontent.com',client_secret:'synthetic-secret'};
const scopes='https://www.googleapis.com/auth/calendar.events.owned https://www.googleapis.com/auth/calendar.events.freebusy';
const code='synthetic/callback-code+test';
const refresh='1//synthetic-token';

async function openLocal(link:string){
  assert.match(link,/^http:\/\/127\.0\.0\.1:\d+\/open\/[\w-]+$/);
  const response=await fetch(link,{redirect:'manual'});
  assert.equal(response.status,302);
  const auth=new URL(response.headers.get('location')!);
  assert.equal(auth.origin+auth.pathname,'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(auth.searchParams.get('redirect_uri'),new URL(link).origin);
  assert.equal(auth.searchParams.get('scope'),scopes);
  assert.equal(auth.searchParams.get('access_type'),'offline');
  assert.equal(auth.searchParams.get('code_challenge_method'),'S256');
  assert.ok(!auth.href.includes(client.client_secret));
  assert.equal(auth.searchParams.has('code_verifier'),false);
  return auth.searchParams;
}

test('Loopback OAuth checks single-use start, state and PKCE without exposing the code',async()=>{
  let auth:URLSearchParams,exchanges=0,browser:Promise<void>|undefined;
  const open=async(link:string)=>{
    auth=await openLocal(link);
    const origin=new URL(link).origin;
    const state=auth.get('state')!;
    const callback=origin+'/?'+new URLSearchParams({state,code});
    for(const url of [link,origin+'/?code=one&state=wrong',callback+'&state='+state,callback+'&code=two',
        callback+'&iss=https://invalid.example',origin+'/not-callback?state='+state+'&code=one']){
      const response=await fetch(url,{redirect:'manual'});
      assert.equal(response.status,400);
      assert.ok(!(await response.text()).includes(code));
    }
    const result=await fetch(callback,{redirect:'manual'});
    assert.equal(result.status,200);
    assert.equal(result.headers.get('cache-control'),'no-store');
    assert.equal(result.headers.get('referrer-policy'),'no-referrer');
    const page=await result.text();
    for(const value of [code,state,client.client_secret,refresh])assert.ok(!page.includes(value));
    assert.match(page,/replaceState/);
  };
  const token=await authorizeCalendar(client,(link:string)=>browser=open(link),async(url,options)=>{
    exchanges++;
    assert.equal(url,'https://oauth2.googleapis.com/token');
    assert.equal(options?.method,'POST');
    assert.equal(options?.redirect,'error');
    const fields=new URLSearchParams(String(options?.body));
    const verifier=fields.get('code_verifier')!;
    assert.match(verifier,/^[\w-]{43,128}$/);
    assert.equal(createHash('sha256').update(verifier).digest('base64url'),auth.get('code_challenge'));
    assert.equal(fields.get('redirect_uri'),auth.get('redirect_uri'));
    assert.equal(fields.get('client_secret'),client.client_secret);
    assert.equal(fields.get('code'),code);
    return Response.json({scope:scopes,refresh_token:refresh});
  });
  await browser;
  assert.equal(exchanges,1);
  assert.equal(token,refresh);
});

test('An abandoned desktop authorization closes the listener without exchanging a code',async()=>{
  let origin='',exchanges=0;
  await assert.rejects(authorizeCalendar(client,(link:string)=>{
    origin=new URL(link).origin;
  },async()=>{
    exchanges++;
    return Response.json({scope:scopes,refresh_token:refresh});
  },150));
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  await assert.rejects(fetch(origin,{signal:AbortSignal.timeout(2000)}));
  assert.equal(exchanges,0);
});

test('Calendar consent requires both scopes, a refresh token and a valid response',async()=>{
  let calls=0;
  for(const kind of ['deny','partial','missing','upstream','network','unsafe']){
    await assert.rejects(authorizeCalendar(client,async(link:string)=>{
      const auth=await openLocal(link);
      const params=new URLSearchParams({state:auth.get('state')!});
      if(kind==='deny')params.set('error','synthetic-denial');
      else params.set('code',code);
      await fetch(new URL(link).origin+'/?'+params,{redirect:'manual'});
    },async()=>{
      calls++;
      if(kind==='network')throw new Error('synthetic-network');
      if(kind==='upstream')return new Response('synthetic-error',{status:400});
      return Response.json({scope:kind==='partial'?scopes.split(' ')[0]:scopes,
        refresh_token:kind==='missing'?null:kind==='unsafe'?refresh+'\nLEAK=1':refresh});
    }),(error:Error)=>!error.message.includes('synthetic'));
  }
  assert.equal(calls,5);
});

test('The local credential file is created in a separate directory for each authorization',async()=>{
  const base=await mkdtemp(join(tmpdir(),'criterion-oauth-test-'));
  const files:string[]=[];
  try{
    for(const value of [refresh,'replacement'])files.push(await saveCalendarEnv(client,value,base));
    assert.notEqual(dirname(files[0]),dirname(files[1]));
    assert.equal((await readFile(files[0],'utf8')).split('\n')[2],'GOOGLE_CALENDAR_REFRESH_TOKEN='+refresh);
    if(process.platform!=='win32'){
      assert.equal((await stat(dirname(files[0]))).mode&0o077,0);
      assert.equal((await stat(files[0])).mode&0o077,0);
    }
  }finally{
    for(const file of files){
      await unlink(file);
      await rmdir(dirname(file));
    }
    await rmdir(base);
  }
});
