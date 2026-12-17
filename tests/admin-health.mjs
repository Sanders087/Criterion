import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTestApp } from './node-app.mjs';

const origin = 'https://criterion.test';
const endpoint = origin + '/api/admin/health/test';
const modelUrl = 'https://api.openai.com/v1/models/gpt-4.1';
const mailUrl = 'https://api.resend.com/domains?limit=1';
const gatewayUrl = 'https://srv678677.hstgr.cloud/criterion-tbank/';
const tokens = {admin:'a', admin2:'b', support:'c', operator:'d', customer:'e'};
const privateText = 'SYNTHETIC-PRIVATE-RESPONSE';
const modelKey = 'synthetic-model-key';
const mailKey = 'synthetic-mail-key';
const terminal = 'fixtureDEMO';
const password = 'fixture-password';
const piiToken = 'synthetic-detector-token-123456789';
const calls = [];
let mailStatus = 403;
let modelBody = JSON.stringify({object:'model',id:'gpt-4.1'});
let contradictBank = false;
let gatewayMode = 'demo';
const reply = (status, body) => ({status,body,headers:{'content-type':'application/json'}});

// Even unexpected requests are recorded and rejected; a regression cannot contact a real provider.
const fetchMock = {dispatch(message) {
  const {url,method,headers,body} = message;
  calls.push({url,method});
  switch (url) {
    case 'http://127.0.0.1:8100/health':
      assert.equal(method,'GET');
      return reply(200,'{"status":"ready","profile":"ru-contract-v2"}');
    case 'http://127.0.0.1:8100/analyze': {
      assert.equal(method,'POST');
      assert.equal(headers.authorization,'Bearer '+piiToken);
      const {texts} = JSON.parse(body);
      const email = 'quality@example.test';
      const spans = texts.flatMap((text,textIndex) => {
        const start = text.indexOf(email);
        return start<0 ? [] : [{textIndex,start,end:start+email.length,entityType:'EMAIL'}];
      });
      return reply(200,JSON.stringify({profile:'ru-contract-v2',offsetUnit:'utf16',spans}));
    }
    case modelUrl:
      assert.equal(method,'GET');
      assert.equal(headers.authorization,'Bearer '+modelKey);
      return reply(200,modelBody);
    case mailUrl:
      assert.equal(method,'GET');
      assert.equal(headers.authorization,'Bearer '+mailKey);
      return reply(mailStatus,mailStatus===200 ? '{"data":[]}' : privateText);
    case gatewayUrl+'health':
      assert.equal(method,'GET');
      assert.equal(headers.authorization,undefined);
      return reply(200,JSON.stringify({ok:true,mode:gatewayMode}));
    case gatewayUrl+'bank/CheckOrder': {
      assert.equal(method,'POST');
      const data = JSON.parse(body);
      assert.deepEqual(Object.keys(data).sort(),['OrderId','TerminalKey','Token']);
      assert.equal(data.TerminalKey,terminal);
      assert.match(data.OrderId,/^[a-f0-9-]{36}$/);
      const hash = createHash('sha256').update(data.OrderId+password+terminal).digest('hex');
      assert.equal(data.Token,hash);
      return reply(200,JSON.stringify({Success:false,ErrorCode:'335',OrderId:contradictBank?'different':data.OrderId}));
    }
    default: throw new Error('Unexpected request in admin health test');
  }
}};

const staff = {CRITERION_ADMIN_IDS:'admin,admin2',CRITERION_SUPPORT_IDS:'support',CRITERION_ORDER_OPERATORS:'operator'};
const app = await createTestApp({fetchMock,bindings:{...staff,
  OPENAI_API_KEY:modelKey, RESEND_API_KEY:mailKey, EMAIL_FROM:'mail@example.test',
  PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',PII_ANALYZER_TOKEN:piiToken,
  TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:password,TBANK_GATEWAY_URL:gatewayUrl,
  TBANK_GATEWAY_SECRET:'a'.repeat(64),TBANK_PUBLIC_URL:origin,TBANK_RECEIPT_MODE:'external',
}});

function seed(instance, roles) {
  const db = instance.database();
  for (const role of roles) {
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
      .bind(role,role+'@example.test','test','test','test',Date.now()).run();
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(
      createHash('sha256').update(tokens[role].repeat(64)).digest('hex'),role,Date.now()+3600000).run();
  }
}
function request(instance, body, {actor='admin',from=origin,method='POST',url=endpoint}={}) {
  const headers = {origin:from,'content-type':'application/json'};
  if (tokens[actor]) headers.cookie='__Host-criterion_session='+tokens[actor].repeat(64);
  return instance.dispatchFetch(url,{method,headers,body:body && JSON.stringify(body)});
}
async function report(target,actor='admin',instance=app) {
  const response = await request(instance,{target},{actor});
  const value = await response.json();
  assert.equal(response.status,200,JSON.stringify(value));
  assert.match(response.headers.get('cache-control'),/no-store/);
  assert.equal(value.target,target);
  assert.ok(Number.isFinite(Date.parse(value.checkedAt)));
  assert.ok(value.steps.length>=1);
  for (const secret of [privateText,modelKey,mailKey,password,piiToken]) assert.ok(!JSON.stringify(value).includes(secret));
  return value.steps;
}

try {
  seed(app,Object.keys(tokens));
  const db = app.database();
  const page = await request(app,undefined,{url:origin+'/admin?tab=health',method:'GET'});
  const html = await page.text();
  assert.equal(page.status,200);
  assert.match(html,/<select[^>]*>[\s\S]*?<option value="all">Весь цикл<\/option><\/select>/);
  assert.match(html,/>Тест<\/button>/);
  assert.ok(calls.every(call=>call.url==='http://127.0.0.1:8100/health'));
  calls.length=0;
  for (const [actor,status] of [['guest',401],['customer',403],['operator',403],['support',403]]) {
    assert.equal((await request(app,{target:'all'},{actor})).status,status);
  }
  assert.equal((await request(app,undefined,{method:'GET'})).status,405);
  assert.equal((await request(app,{target:'all'},{from:'https://other.example.test'})).status,403);
  for (const body of [{target:'not-a-system'},{target:'bank',url:'https://other.example.test'},{}]) {
    assert.equal((await request(app,body)).status,400);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_events WHERE action='health.test'").first().n,0);
  assert.equal(calls.length,0);

  const all = await report('all');
  assert.deepEqual(all.map(s=>s.status),['passed','passed','passed','skipped','passed','passed','passed','passed','passed','passed'],JSON.stringify(all));
  assert.match(all[3].detail,/отправку/);
  assert.deepEqual(calls.map(c=>c.url).sort(),['http://127.0.0.1:8100/analyze',modelUrl,mailUrl,gatewayUrl+'bank/CheckOrder',gatewayUrl+'health'].sort());
  for (const table of ['payment_orders','documents','order_video_uploads','order_video_chunks']) {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM '+table).first().n,0);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounts').first().n,Object.keys(tokens).length);
  assert.deepEqual(db.prepare('SELECT actor,action,target FROM admin_events').all().results.map(row=>({...row})),
    [{actor:'admin',action:'health.test',target:'all'}]);

  modelBody = privateText.repeat(1500);
  assert.equal((await report('ai'))[0].status,'failed');
  mailStatus = 200;
  assert.equal((await report('resend'))[0].status,'passed');
  mailStatus = 401;
  assert.equal((await report('resend'))[0].status,'failed');
  contradictBank = true;
  assert.equal((await report('bank'))[0].status,'failed');
  gatewayMode = 'live';
  assert.equal((await report('paymentGateway'))[0].status,'failed');
  const before = calls.length;
  for (let i=0;i<8;i++) assert.equal((await report('sqlite','admin2'))[0].status,'passed');
  assert.equal((await request(app,{target:'all'},{actor:'admin2'})).status,429);
  assert.equal(calls.length,before);
} finally { await app.dispose(); }

const direct = await createTestApp({fetchMock,bindings:{...staff,TBANK_TRANSPORT:'direct'}});
try {
  seed(direct,['admin']);
  const before = calls.length;
  const all = await report('all','admin',direct);
  assert.deepEqual(all.map(s=>s.status),['passed','skipped','skipped','skipped','skipped','skipped','passed','passed','passed','passed'],JSON.stringify(all));
  assert.match(all[5].detail,/напрямую/);
  assert.equal(calls.length,before);
} finally { await direct.dispose(); }
console.log('Admin health tests passed: roles, origin, provider responses, isolated order and video, skipped dependencies and rate limit.');
