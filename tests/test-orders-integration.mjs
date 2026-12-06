import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {createTestApp} from './node-app.mjs';

const origin = 'https://criterion.test';
const bankCalls = [];
const app = await createTestApp({
  bindings:{CRITERION_ADMIN_IDS:'admin', CRITERION_SUPPORT_IDS:'support', TBANK_ENABLED:'true',
    TBANK_TERMINAL_KEY:'fixtureDEMO', TBANK_PASSWORD:'fixture-only', PAYMENT_RECONCILIATION_ENABLED:'false'},
  fetchMock:{async dispatch(message) {
    bankCalls.push(new URL(message.url).origin);
    throw new Error('Unexpected provider request during a test order');
  }},
});

try {
  const db = app.database(), sessions = new Map();
  for (const id of ['admin','buyer','other','support']) {
    const token = randomUUID().replaceAll('-','') + randomUUID().replaceAll('-','');
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at,email_verified_at) VALUES(?,?,?,?,?,?,?)')
      .bind(id,id+'@example.test','fixture','fixture','fixture',Date.now(),Date.now()).run();
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
      .bind(createHash('sha256').update(token).digest('hex'),id,Date.now()+3600000).run();
    sessions.set(id,token);
  }
  async function request(account, path, data, expected=200, requestOrigin=origin) {
    const headers = {Origin:requestOrigin, 'Content-Type':'application/json'};
    if (account) headers.Cookie = '__Host-criterion_session='+sessions.get(account);
    const response = await app.dispatchFetch(origin+path,{
      method:data===undefined?'GET':'POST', headers, body:JSON.stringify(data),
    });
    const reply = await response.json();
    assert.equal(response.status,expected,path+' '+JSON.stringify(reply).slice(0,200));
    return reply;
  }

  const collection = '/api/admin/test-orders';
  const input = {requestId:randomUUID(), ownerId:'buyer', packageId:'contract'};
  const userAction = (id,account,action,expected) => request(account,'/api/payments/test/'+id,{action},expected);
  const adminAction = (id,action,expected) => request('admin',collection+'/'+id,{action},expected);
  await request(null,collection,input,401);
  for (const role of ['buyer','support']) await request(role,collection,input,403);
  await request('admin',collection,input,403,'https://other.example.test');
  await request('admin',collection,{...input,ownerId:'missing'},404);
  for (const status of ['blocked','archived']) {
    db.prepare('UPDATE accounts SET status=? WHERE id=?').bind(status,'buyer').run();
    await request('admin',collection,input,409);
    assert.equal(db.prepare('SELECT 1 FROM payment_orders WHERE id=?').bind(input.requestId).first(),null);
    assert.equal(db.prepare("SELECT 1 FROM documents WHERE owner='buyer'").first(),null);
  }
  db.prepare("UPDATE accounts SET status='active' WHERE id='buyer'").run();
  const created = await request('admin',collection,input,201);
  assert.deepEqual(await request('admin',collection,input,201),created);
  await request('admin',collection,{...input,ownerId:'admin'},409);
  const {documentId,orderId} = created;
  const docPath = '/api/documents/'+documentId;
  await request('other',docPath,undefined,404);
  const draft = await request('buyer',docPath);
  assert.equal(draft.billing.locked,true);
  assert.equal(draft.billing.testOrder.id,orderId);
  assert.ok(draft.sections.every(section=>!section.content));
  await userAction(orderId,'other','confirm',404);
  await request('buyer','/api/payments/test/'+orderId,{action:'confirm'},403,'https://other.example.test');
  await request('buyer','/api/payments/checkout',{documentId,packageId:'contract'},409);
  await request('admin','/api/admin/orders/'+orderId+'/reconcile',{},409);

  const select = {documentId,packageId:'video',acknowledge:true};
  const updated = await request('buyer','/api/payments/package',select);
  const active = updated.billing.testOrder.id;
  assert.notEqual(active,orderId);
  const retry = await request('buyer','/api/payments/package',select);
  assert.equal(retry.billing.testOrder.id,active);
  await userAction(orderId,'buyer','confirm',409);
  assert.equal((await adminAction(orderId,'cancel')).status,'CANCELED');
  assert.equal((await userAction(active,'buyer','confirm')).status,'CONFIRMED');
  assert.equal((await adminAction(active,'confirm')).status,'CONFIRMED');
  await adminAction(active,'cancel',409);
  const status = await request('buyer','/api/payments/status',{documentId});
  assert.equal(status.status,'CONFIRMED');
  assert.equal(status.document.billing.locked,false);
  assert.equal(status.document.billing.aiRemaining,0);
  assert.ok(status.document.sections.some(section=>section.content));
  assert.equal(status.document.order.isTest,true);
  assert.equal(status.document.order.snapshot.video,true);
  assert.equal(db.prepare("SELECT count(*) n FROM admin_events WHERE target=? AND action='test_order.confirmed'").bind(active).first().n,1);

  const own = await request('admin',collection,{requestId:randomUUID(),packageId:'video'},201);
  assert.equal((await adminAction(own.orderId,'cancel')).status,'CANCELED');
  assert.equal((await userAction(own.orderId,'admin','cancel')).status,'CANCELED');
  await userAction(own.orderId,'admin','confirm',409);
  assert.equal((await request('admin','/api/documents/'+own.documentId)).billing.locked,true);

  const realDoc = randomUUID(), realOrder = randomUUID();
  db.prepare("INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state) VALUES(?,'buyer','Fixture','services','draft','{}',1,1,'unpaid')").bind(realDoc).run();
  db.prepare("INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at) VALUES(?,?,'buyer',?,19900,'fixture','NEW',1,1)")
    .bind(realOrder,realDoc,realDoc).run();
  for (const action of ['cancel','confirm']) {
    await adminAction(realOrder,action,404);
    await userAction(realOrder,'buyer',action,404);
  }
  assert.equal(db.prepare('SELECT status FROM payment_orders WHERE id=?').bind(realOrder).first().status,'NEW');
  assert.equal(db.prepare('SELECT billing_state FROM documents WHERE id=?').bind(realDoc).first().billing_state,'unpaid');
  const tests = await request('admin','/api/admin/orders?mode=test');
  assert.ok(tests.items.length>=3 && tests.items.every(row=>row.isTest));
  assert.equal(db.prepare('SELECT count(*) n FROM payment_events').first().n,0);
  assert.deepEqual(bankCalls,[]);
  console.log('Test orders HTTP checks passed: admin and owner permissions, package changes, idempotency, confirmation, cancellation and separation from bank orders.');
} finally {
  await app.dispose();
}
