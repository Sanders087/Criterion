import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test';
const path='/api/auth/link';
const email='customer@example.test';
const hash=value=>createHash('sha256').update(value).digest('hex');
const sent=[];
let requests=0;
const providerGate=Promise.withResolvers();
const app=await createTestApp({
  bindings:{RESEND_API_KEY:'synthetic-mail-key', EMAIL_FROM:'Criterion <mail@example.test>', CRITERION_ADMIN_IDS:'staff-env'},
  fetchMock:{async dispatch(request){
    assert.equal(request.url,'https://api.resend.com/emails');
    assert.equal(request.method,'POST');
    const message=JSON.parse(request.body);
    sent.push(message);
    const recipient=message.to[0];
    if(recipient==='slow@example.test')await providerGate.promise;
    if(recipient==='lost@example.test')throw new DOMException('Lost reply','TimeoutError');
    const rejectMail=recipient==='rejected@example.test';
    return {
      status:rejectMail?422:200, headers:{'content-type':'application/json'},
      body:JSON.stringify(rejectMail?{message:'private-provider-failure'}:{id:randomUUID()}),
    };
  }},
});
const db=app.database();
const account=address=>db.prepare('SELECT * FROM accounts WHERE email=?').bind(address).first();
const sessionCount=()=>db.prepare('SELECT count(*) AS n FROM sessions').first().n;
const clearLimits=()=>db.prepare('DELETE FROM auth_limits').run();
const cookie=response=>response.headers.get('set-cookie')?.split(';')[0];
const requestBody=address=>({action:'request',email:address});
const consumeBody=token=>({action:'consume',token});

async function request(body,headers={},url=path) {
  const response=await app.dispatchFetch(origin+url,{
    method:body?'POST':'GET',
    headers:{origin,'content-type':'application/json','cf-connecting-ip':'192.0.2.1',...headers},
    body:body?JSON.stringify(body):undefined,
  });
  requests++;
  const data=await response.json();
  if(url===path){
    assert.match(response.headers.get('cache-control')||'',/no-store/);
    if(body.action==='request'||!response.ok)assert.equal(cookie(response),undefined);
    assert.ok(!JSON.stringify(data).includes(body.token||body.email));
  }
  return {status:response.status,headers:response.headers,data};
}

async function waitFor(check) {
  const deadline=Date.now()+5000;
  while(!check()&&Date.now()<deadline)await delay(15);
  assert.ok(check(),'Expected asynchronous local mail processing');
}

function extractToken(address) {
  const mail=sent.at(-1);
  assert.deepEqual(mail.to,[address]);
  const href=mail.text.match(/https:\/\/criterion\.test\/auth#\S+/)?.[0];
  assert.ok(href,'Expected a same-origin link with a URL fragment');
  const fragment=new URLSearchParams(new URL(href).hash.slice(1));
  assert.equal(fragment.get('action'),'login');
  const token=fragment.get('token');
  assert.ok(/^[a-f0-9]{64}$/.test(token));
  assert.ok(!app.logs().includes(token)&&!app.logs().includes(address));
  return token;
}

async function issue(address) {
  const before=sent.length;
  const result=await request(requestBody(address));
  assert.equal(result.status,200);
  assert.equal(result.data.ok,true);
  await waitFor(()=>sent.length===before+1);
  return extractToken(address);
}

function fixture(id,{status='active',verified=true,password='synthetic-hash'}={}) {
  const address=id+'@example.test';
  db.prepare("INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at,status) VALUES(?,?,?,?,?,?,?,?)")
    .bind(id,address,password,'fixture','fixture',verified?Date.now():null,Date.now(),status).run();
  return address;
}

try {
  assert.equal((await request(requestBody(email),{origin:'https://other.test'})).status,403);
  assert.equal((await request(requestBody(email),{'sec-fetch-site':'cross-site'})).status,403);
  assert.equal((await request(requestBody('invalid-address'))).status,400);
  assert.equal(sent.length,0);

  const first=await request(requestBody(email.toUpperCase()));
  assert.equal(first.status,200);
  assert.equal(first.data.ok,true);
  await waitFor(()=>sent.length===1);
  const token=extractToken(email);
  assert.equal(account(email),null);
  const row=db.prepare('SELECT * FROM login_links WHERE email=?').bind(email).first();
  assert.equal(row.token_hash,hash(token));
  assert.ok(!JSON.stringify(row).includes(token));
  assert.ok(row.expires_at>Date.now()&&row.expires_at<=Date.now()+900000);
  assert.equal((await request(consumeBody(token),{origin:'https://other.test'})).status,403);
  assert.equal((await request({action:'verify',token},{},'/api/auth/email')).status,401);
  assert.equal(sessionCount(),0);

  const race=await Promise.all([request(consumeBody(token)),request(consumeBody(token))]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,400]);
  const success=race.find(r=>r.status===200);
  assert.equal(success.data.ok,true);
  assert.match(success.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Lax/);
  const sid=cookie(success);
  assert.equal(sessionCount(),1);
  const customer=account(email);
  assert.ok(customer.email_verified_at);
  assert.equal(customer.password_hash,'');
  const session=db.prepare('SELECT account_id,login_method FROM sessions WHERE token_hash=?').bind(hash(sid.split('=')[1])).first();
  assert.equal(session.account_id,customer.id);
  assert.equal(session.login_method,'email');
  assert.equal((await request(null,{cookie:sid},'/api/workspace')).data.user.email,email);
  assert.equal((await request(consumeBody(token))).status,400);
  assert.ok(!app.logs().includes(token)&&!app.logs().includes(sid));

  const older=await issue(email);
  const newer=await issue(email);
  assert.equal((await request(consumeBody(newer))).status,200);
  assert.equal((await request(consumeBody(older))).status,400);
  assert.equal(account(email).id,customer.id);

  // Checkout records the address before it has been verified. A mailed link
  // must establish ownership without creating a duplicate or replacing another user's session.
  const pending=fixture('from-checkout',{password:'',verified:false});
  const link=await issue(pending);
  assert.equal((await request(consumeBody(link),{cookie:sid})).status,409);
  assert.equal(account(pending).email_verified_at,null);
  assert.equal((await request(null,{cookie:sid},'/api/auth')).data.user.email,email);
  const linked=await request(consumeBody(link));
  assert.equal(linked.status,200);
  assert.equal(account(pending).id,'from-checkout');
  assert.ok(account(pending).email_verified_at);
  assert.equal((await request(null,{cookie:cookie(linked)},'/api/workspace')).data.user.email,pending);

  const expired=await issue('expired@example.test');
  db.prepare('UPDATE login_links SET expires_at=? WHERE token_hash=?').bind(Date.now()-1,hash(expired)).run();
  assert.equal((await request(consumeBody(expired))).status,400);
  assert.equal(account('expired@example.test'),null);

  // A link is bound to the identity and privileges at issue time.
  const collision=await issue('collision@example.test');
  fixture('collision',{verified:false});
  assert.equal((await request(consumeBody(collision))).status,400);
  assert.equal(account('collision@example.test').email_verified_at,null);
  const changed=await issue(fixture('changed'));
  db.prepare("UPDATE accounts SET password_hash='new-hash' WHERE id='changed'").run();
  assert.equal((await request(consumeBody(changed))).status,400);
  const blocked=await issue(fixture('blocked'));
  db.prepare("UPDATE accounts SET status='blocked', management_version=management_version+1 WHERE id='blocked'").run();
  assert.equal((await request(consumeBody(blocked))).status,400);

  clearLimits();
  const promoted=await issue(email);
  db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'admin')").bind(customer.id).run();
  assert.equal((await request(consumeBody(promoted))).status,400);
  assert.ok([401,403].includes((await request(null,{cookie:sid},'/api/admin/settings')).status));
  const mailCount=sent.length;
  const linksFor=address=>db.prepare('SELECT count(*) AS n FROM login_links WHERE email=?').bind(address).first().n;
  for(const address of [email,fixture('staff-env'),fixture('legacy',{verified:false}), 'blocked@example.test', fixture('archived',{status:'archived'})]) {
    const before=linksFor(address);
    const skipped=await request(requestBody(address));
    assert.equal(skipped.status,200);
    assert.deepEqual(skipped.data,first.data);
    assert.ok(linksFor(address)<=before);
  }
  assert.equal(sent.length,mailCount);

  // A slow provider must not delay the generic registration/login acknowledgement.
  try {
    const slow=await Promise.race([request(requestBody('slow@example.test')),delay(3000,null,{ref:false})]);
    assert.ok(slow,'The acknowledgement must not wait for the email provider');
    assert.equal(slow.status,first.status);
    assert.deepEqual(slow.data,first.data);
    await waitFor(()=>sent.length===mailCount+1);
    assert.equal(linksFor('slow@example.test'),1);
  } finally { providerGate.resolve(); }
  const lost=await issue('lost@example.test');
  assert.equal((await request(consumeBody(lost))).status,200);


  const rejected=await request(requestBody('rejected@example.test'));
  assert.equal(rejected.status,200);
  assert.deepEqual(rejected.data,first.data);
  await waitFor(()=>sent.at(-1)?.to[0]==='rejected@example.test'&&linksFor('rejected@example.test')===0);
  assert.equal((await request(consumeBody(extractToken('rejected@example.test')))).status,400);
  assert.ok(!app.logs().includes('private-provider-failure'));

  clearLimits();
  for(let i=1;i<=3;i++)assert.equal((await request(requestBody('limited@example.test'),{'cf-connecting-ip':'192.0.2.'+i})).status,200);
  const limit=await request(requestBody('LIMITED@example.test'),{'cf-connecting-ip':'192.0.2.4'});
  assert.equal(limit.status,429);
  assert.ok(Number(limit.headers.get('retry-after'))>0);
  clearLimits();
  for(let i=0;i<20;i++)assert.equal((await request(requestBody('ip-limit-'+i+'@example.test'))).status,200);
  assert.equal((await request(requestBody('ip-excess@example.test'))).status,429);
  const invalid=hash('unknown token');
  for(let i=1;i<=5;i++)assert.equal((await request(consumeBody(invalid),{'cf-connecting-ip':'192.0.2.'+i})).status,400);
  assert.equal((await request(consumeBody(invalid),{'cf-connecting-ip':'192.0.2.6'})).status,429);

  console.log('Passwordless login passed: '+requests+' local requests with simulated mail. Verified single use, races, expiry, privilege changes, privacy, origin and rate limiting.');
}finally{
  await app.dispose();
}
