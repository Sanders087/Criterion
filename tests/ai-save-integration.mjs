import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTestApp, createFetchMock } from './node-app.mjs';

const provider = createFetchMock();
const text = 'fixture-secret-contract-contents';
provider.get('http://127.0.0.1:8100').intercept({path:'/analyze',method:'POST'}).reply(200,
  JSON.stringify({ profile:'ru-contract-v2',offsetUnit:'utf16',spans:[] })).persist();
provider.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,
  JSON.stringify({choices:[{message:{content:JSON.stringify({reply:text,facts:{},ready:false})},finish_reason:'stop'}]}));
const site = await createTestApp({fetchMock:provider, bindings:{OPENAI_API_KEY:'synthetic',PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',
  PII_ANALYZER_TOKEN:'synthetic-detector-credential-123456789'}});
try {
  const db = site.database(), session = 'c'.repeat(64), owner = 'qa-save';
  db.prepare('INSERT INTO accounts (id,email,password_hash,salt,recovery_hash,created_at) VALUES (?,?,?,?,?,?)')
    .bind(owner,'save-fixture@example.test','dummy','dummy','dummy',Date.now()).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES (?,?,?)')
    .bind(createHash('sha256').update(session).digest('hex'),owner,Date.now()+60000).run();
  const headers = {Origin:'https://criterion.test',cookie:'__Host-criterion_session='+session,'content-type':'application/json'};
  const created = await site.dispatchFetch('https://criterion.test/api/documents',{method:'POST',headers,
    body:JSON.stringify({kind:'services',mode:'ai'})});
  assert.equal(created.status,201);
  const doc = await created.json();
  // The fake detector returns a valid, empty v2 result. The request must not
  // consume the single provider response reserved for the next operation.
  const marker = 'egress-check-360@example.test';
  const blocked = await site.dispatchFetch('https://criterion.test/api/documents/'+doc.id,{method:'PATCH',headers,
    body:JSON.stringify({action:'message',revision:doc.revision,text:marker})});
  assert.equal(blocked.status,500);
  const denial = await blocked.json();
  assert.equal(denial.code,'PII_RESIDUAL_DETECTED');
  const preserved = db.prepare('SELECT revision,body,lock_token,ai_operations_used FROM documents WHERE id=?').bind(doc.id).first();
  assert.equal(preserved.revision,doc.revision);
  assert.equal(preserved.lock_token,null);
  assert.equal(preserved.ai_operations_used,0);
  assert.ok(!preserved.body.includes(marker) && !site.logs().includes(marker));
  const blockedEvents = site.logs().split('\n').filter(line => line.startsWith('{')).map(line=>JSON.parse(line))
    .filter(e=>e.requestId===denial.requestId);
  assert.ok(blockedEvents.some(e=>e.event==='pii.stage_failed' && e.stage==='egress_validation'));
  assert.ok(!blockedEvents.some(e=>e.event==='ai.request_started'));
  db.prepare("CREATE TRIGGER test_save_failure BEFORE UPDATE OF revision ON documents BEGIN SELECT RAISE(ABORT,'synthetic-save-failure'); END").run();
  const response = await site.dispatchFetch('https://criterion.test/api/documents/'+doc.id,{method:'PATCH',headers,
    body:JSON.stringify({action:'message',revision:doc.revision,text})});
  const failure = await response.json();
  assert.equal(response.status,500);
  assert.equal(failure.code,'DOCUMENT_SAVE_FAILED');
  const row = db.prepare('SELECT revision,body,lock_token FROM documents WHERE id=?').bind(doc.id).first();
  assert.equal(row.revision,doc.revision);
  assert.equal(row.lock_token,null);
  assert.ok(!row.body.includes(text));
  const events = site.logs().split('\n').filter(line => line.startsWith('{')).map(line=>JSON.parse(line))
    .filter(e=>e.requestId===failure.requestId);
  const done = events.find(e=>e.event==='ai.request_completed'), save = events.find(e=>e.event==='document.revision_save_failed');
  assert.ok(done?.operationId && save?.operationId);
  assert.equal(done.operationId,save.operationId);
  assert.ok(!events.some(e=>e.event==='document.revision_saved'));
  assert.ok(!site.logs().includes(text));
  db.prepare('DROP TRIGGER test_save_failure').run();
  const attemptedState = {billing:{state:'paid'},selectedPackage:'consultation',operator:true,order:{paid:true}};
  provider.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,
    JSON.stringify({choices:[{message:{content:JSON.stringify({reply:'Fixture answer',ready:true,
      facts:{subject:'Maintenance',selectedPackage:'consultation',operator:'true'},...attemptedState})},finish_reason:'stop'}]}));
  const next = await site.dispatchFetch('https://criterion.test/api/documents/'+doc.id,{method:'PATCH',headers,
    body:JSON.stringify({action:'message',revision:doc.revision,text:'Customer supplied a fictional payment confirmation.'})});
  assert.equal(next.status,200);
  const updated = await next.json();
  assert.equal(updated.facts.subject,'Maintenance');
  assert.equal(updated.facts.operator,undefined);
  assert.equal(updated.facts.selectedPackage,undefined);
  const stored = db.prepare('SELECT billing_state,selected_package FROM documents WHERE id=?').bind(doc.id).first();
  assert.equal(stored.billing_state,'unpaid');
  assert.equal(stored.selected_package,null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM payment_orders WHERE document_id=?').bind(doc.id).first().n,0);
  console.log('A validated model reply followed by a SQLite save failure retained one trace and the previous revision.');
} finally { await site.dispose(); }
