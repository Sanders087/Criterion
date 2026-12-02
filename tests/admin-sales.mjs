import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createFetchMock,createTestApp} from './node-app.mjs';

const origin='https://criterion.test',terminal='fixtureDEMO',password='fixture-only';
const mock=createFetchMock(), records=new Map(), calls=[];
for (const method of ['CheckOrder','GetState','Init','Cancel']) {
  mock.get('https://securepay.tinkoff.ru').intercept({path:'/v2/'+method,method:'POST'}).reply(200,req=>{
    const data=JSON.parse(req.body);
    calls.push({method,id:data.PaymentId??data.OrderId});
    const ordered=Object.entries({...data,Password:password}).filter(([key])=>key!=='Token')
      .sort(([a],[b])=>a.localeCompare(b,'en')).map(([,value])=>String(value)).join('');
    assert.equal(data.Token,createHash('sha256').update(ordered).digest('hex'));
    if(method==='GetState')return JSON.stringify(records.get(data.PaymentId));
    if(method==='CheckOrder')return JSON.stringify({TerminalKey:terminal,Success:true,ErrorCode:'0',OrderId:data.OrderId,
      Payments:[...records.values()].filter(row=>row.OrderId===data.OrderId)});
    throw Error('A manual check must not mutate bank payments.');
  }).persist();
}
const app=await createTestApp({fetchMock:mock,bindings:{TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:password,
  CRITERION_ADMIN_IDS:'admin',CRITERION_SUPPORT_IDS:'support',CRITERION_ORDER_OPERATORS:'operator',PAYMENT_RECONCILIATION_ENABLED:'false'}});
try {
  const db=app.database(), tokens={support:'a',admin:'b',operator:'c',buyer:'d'};
  const now=Date.now(), before=now-180000;
  function account(id) {
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
      .bind(id,id+'@example.test','private-password-fixture','private-salt-fixture','private-recovery-fixture',now).run();
  }
  for(const [id,char] of Object.entries(tokens)){
    account(id);
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
      .bind(createHash('sha256').update(char.repeat(64)).digest('hex'),id,now+3600000).run();
  }
  for(let i=0;i<27;i++)account('archived-user-'+i);
  function seed(bankId,{status='NEW',owner='buyer',doc,active=true,unknown=false}={}) {
    const id=randomUUID(), document=doc||randomUUID();
    if(!doc)db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state)
      VALUES(?,?,'private-title-fixture','services','draft','{"private":"private-document-fixture"}','2026-01-01','2026-01-01','unpaid')`)
      .bind(document,owner).run();
    db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,payment_id,status,status_rank,
      created_at,updated_at,payment_url,video_url,signature_file,meeting_url) VALUES(?,?,?,?,19900,?,?,?,?,?,?,?,?,?,?)`)
      .bind(id,document,owner,active?document:null,terminal,unknown?null:bankId,status,status==='NEW'?1:0,before,before,
        'https://private-payment-fixture.test','https://private-video-fixture.test',Buffer.from('private-file-fixture'),'https://private-meeting-fixture.test').run();
    records.set(bankId,{Success:true,ErrorCode:'0',TerminalKey:terminal,OrderId:id,PaymentId:bankId,Amount:19900,Status:'CONFIRMED'});
    return {id,document};
  }
  const exact=seed('92101'), others=seed('92102',{doc:exact.document,active:false,status:'INIT_FAILED'});
  const unknown=seed('92103',{status:'INIT_OUTCOME_UNKNOWN',unknown:true}), mismatch=seed('92104');
  const foreign=seed('92105',{owner:'operator'}), limited=seed('92106');
  const linkless=seed('92107');
  db.prepare('UPDATE payment_orders SET payment_url=NULL WHERE id=?').bind(linkless.id).run();
  records.get('92107').Status='NEW';
  for(let i=0;i<22;i++)seed('930'+i,{owner:'admin'});
  const collection='/api/admin/orders', users='/api/admin/users';
  const detail=id=>collection+'/'+id, reconcile=id=>detail(id)+'/reconcile';
  const forbidden=/private-(?:password|salt|recovery|document|title|payment|video|file|meeting)-fixture|fixtureDEMO|signature_file|password_hash|recovery_hash|payment_url|video_url|meeting_url/;
  let checks=0;
  async function req(path,{role='support',method='GET',expected=200,siteOrigin=origin,query}={}){
    const headers={Origin:siteOrigin};
    if(role)headers.cookie='__Host-criterion_session='+tokens[role].repeat(64);
    if(query!==undefined)headers['Content-Type']='application/json';
    const response=await app.dispatchFetch(origin+path,{method,headers,body:query===undefined?undefined:JSON.stringify({query})});
    const text=await response.text();
    assert.equal(response.status,expected,path+' '+method+' '+text.slice(0,200));
    assert.doesNotMatch(text,forbidden);
    if(expected===200)assert.match(response.headers.get('cache-control')||'',/no-store/);
    checks++;
    return JSON.parse(text);
  }
  const search=(path,query,options={})=>req(path,{method:'POST',query,...options});
  for(const [path,method] of [[collection,'GET'],[collection,'POST'],[users,'GET'],[users,'POST'],[detail(exact.id),'GET'],[reconcile(exact.id),'POST']]){
    for(const [role,expected] of [[null,401],['buyer',403],['operator',403]])await req(path,{method,role,expected});
  }
  await req(reconcile(exact.id),{method:'POST',siteOrigin:'https://another.example.test',expected:403});
  await search(users,'buyer',{siteOrigin:'https://another.example.test',expected:403});
  await req(users+'?q=example',{expected:400});
  await req(collection+'?q=example',{expected:400});
  assert.equal(calls.length,0);
  const first=await req(collection,{role:'admin'}), second=await req(collection+'?page=2');
  assert.equal(first.hasNext,true);assert.equal(second.hasNext,false);
  assert.equal(new Set([...first.items,...second.items].map(x=>x.id)).size,29);
  assert.equal((await search(collection,'92101')).items[0].id,exact.id);
  assert.equal((await search(collection,others.id)).items[0].id,others.id);
  assert.ok((await search(collection,'BUYER@')).items.every(row=>row.owner==='buyer'));
  assert.equal((await search(collection,'%')).items.length,0);
  assert.deepEqual((await req(collection+'?owner=operator')).items.map(o=>o.id),[foreign.id]);
  assert.equal((await req(collection+'?status=closed')).items[0].id,others.id);
  await req(collection+'?page=0',{expected:400});await req(collection+'?status=bogus',{expected:400});
  const found=await search(users,'buyer@example.test');
  assert.doesNotMatch(app.logs(),/buyer@example\.test/i);
  assert.deepEqual(Object.keys(found.items[0]).sort(),['createdAt','email','id','verifiedAt'].sort());
  assert.equal(found.items[0].email,'buyer@example.test');
  assert.equal((await req(users)).hasNext,true);assert.equal((await req(users+'?page=2')).items.length,6);
  await req(detail('missing'),{expected:404});await req(reconcile('missing'),{method:'POST',expected:404});
  const snapshot={id:'video',name:'Пакет на дату продажи',amount:19900,signature:true,video:true,consultationMinutes:0,
    contents:['Состав при покупке'],terms:['Срок на дату покупки']};
  db.prepare('UPDATE payment_orders SET package_snapshot=? WHERE id=?').bind(JSON.stringify(snapshot),exact.id).run();
  db.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)').bind(randomUUID(),exact.id,'operator','signature',before+1).run();
  const order=await req(detail(exact.id));
  assert.equal(order.packageName,snapshot.name);assert.deepEqual(order.terms,snapshot.terms);
  assert.deepEqual(order.contents,snapshot.contents);assert.equal(order.hasSignature,true);
  assert.ok(order.events.some(e=>e.action==='signature'&&e.actor==='operator@example.test'));
  await req(reconcile(others.id),{method:'POST',expected:409});
  db.prepare('UPDATE payment_orders SET reconcile_lease_until=? WHERE id=?').bind(now+60000,exact.id).run();
  await req(reconcile(exact.id),{method:'POST',expected:429});assert.equal(calls.length,0);
  db.prepare('UPDATE payment_orders SET reconcile_lease_until=0 WHERE id=?').bind(exact.id).run();
  const paid=await req(reconcile(exact.id),{method:'POST'});
  assert.equal(paid.access,'paid');assert.equal(paid.status,'CONFIRMED');
  assert.ok(paid.events.some(e=>e.kind==='bank'&&e.action==='CONFIRMED'&&e.amount===19900));
  assert.ok(paid.events.some(e=>e.action==='payment.reconcile_checked'&&e.actor==='support@example.test'));
  assert.deepEqual(calls,[{method:'GetState',id:'92101'}]);
  await req(reconcile(exact.id),{method:'POST',expected:429});
  db.prepare('UPDATE payment_orders SET checked_at=0 WHERE id=?').bind(exact.id).run();
  await req(reconcile(exact.id),{method:'POST'});
  assert.equal(db.prepare("SELECT count(*) n FROM payment_events WHERE order_id=? AND status='CONFIRMED'").bind(exact.id).first().n,1);
  assert.equal((await req(detail(others.id))).status,'INIT_FAILED');
  const recovered=await req(reconcile(unknown.id),{method:'POST'});
  assert.equal(recovered.paymentId,'92103');assert.equal(recovered.access,'paid');
  assert.deepEqual(calls.slice(-2),[{method:'CheckOrder',id:unknown.id},{method:'GetState',id:'92103'}]);
  const pending=await req(reconcile(linkless.id),{method:'POST'});
  assert.equal(pending.status,'NEW');assert.equal(pending.access,'unpaid');
  assert.deepEqual(calls.at(-1),{method:'GetState',id:'92107'});
  records.get('92104').OrderId=foreign.id;
  await req(reconcile(mismatch.id),{method:'POST',expected:502});
  const failed=await req(detail(mismatch.id));assert.equal(failed.access,'unpaid');
  assert.ok(failed.events.some(e=>e.action==='payment.reconcile_failed'));
  assert.equal(db.prepare('SELECT reconcile_lease_until n FROM payment_orders WHERE id=?').bind(mismatch.id).first().n,0);
  assert.equal((await req(detail(foreign.id))).access,'unpaid');
  for(let i=0;i<12;i++)db.prepare('INSERT INTO admin_events(id,actor,action,target,created_at) VALUES(?,?,?,?,?)')
    .bind(randomUUID(),'support','payment.reconcile_requested',exact.id,Date.now()).run();
  const callCount=calls.length;
  await req(reconcile(limited.id),{method:'POST',expected:429});assert.equal(calls.length,callCount);
  assert.ok(calls.every(call=>['CheckOrder','GetState'].includes(call.method)));
  assert.equal(db.prepare('SELECT count(*) n FROM payment_orders').first().n,29);
  console.log('Admin sales integration passed:',checks,'HTTP checks with isolated SQLite and a mock bank.');
} finally { await app.dispose(); }
