import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createTestApp } from './node-app.mjs';

const origin = 'https://criterion.test';
const terminal='synthetic',password='fixture-video-only';
const chunkSize = 1024 * 1024;
const app = await createTestApp({ bindings: {
  TBANK_ENABLED:'true', TBANK_TERMINAL_KEY:terminal, TBANK_PASSWORD:password, TBANK_PUBLIC_URL:origin,
  CRITERION_ORDER_OPERATORS: 'operator', CRITERION_ADMIN_IDS: 'admin', CRITERION_SUPPORT_IDS: 'support',
} });
const db = app.database(), sessions = new Map();
const now = Date.now(), videoOrder = 'training-video', legacyLink = 'https://private.example.test/old-video';
let checks = 0;

function account(role) {
  const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  sessions.set(role, '__Host-criterion_session=' + token);
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
    .bind(role, role+'@example.test', 'fixture', 'fixture', 'fixture', now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'), role, now+3600000).run();
}
function createOrder(id, { status = 'CONFIRMED', video = true, link = null } = {}) {
  const doc = randomUUID();
  const snapshot = { id: video?'video':'contract', name: id, amount: 99900, signature: video,
    video, consultationMinutes: 0, terms: [], contents: [] };
  db.prepare('INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(doc,'buyer',id,'services','final','{}',new Date(now).toISOString(),new Date(now).toISOString(),'paid').run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at,
    package_snapshot,signature_file,video_url) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id,doc,'buyer',snapshot.amount,'synthetic',status,now,now,JSON.stringify(snapshot),Buffer.from('fixture'),link).run();
  if(status==='CONFIRMED'){
    db.prepare(`UPDATE payment_orders SET active_document=document_id,status_rank=20,operation_id=? WHERE id=?`)
      .bind('o_'+randomUUID(),id).run();
    db.prepare("INSERT INTO payment_events VALUES(?,?,'CONFIRMED',?,?)").bind(randomUUID(),id,snapshot.amount,now).run();
  }
  return doc;
}

async function notify(id,status='PARTIAL_REFUNDED'){
  const event={TerminalKey:terminal,OrderId:id,PaymentId:id===videoOrder?'7001':'7002',Success:true,
    ErrorCode:'0',Status:status,Amount:status==='REFUNDED'?99900:10000};
  event.Token=createHash('sha256').update(Object.entries({...event,Password:password})
    .sort(([a],[b])=>a.localeCompare(b)).map(([,value])=>String(value)).join('')).digest('hex');
  const response=await app.dispatchFetch(origin+'/api/payments/tbank/notification',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(event)});
  assert.equal(response.status,200);
  assert.equal(await response.text(),'OK');
  checks++;
}
const accessPath=id=>'/api/admin/orders/'+id+'/refund-access';
async function resolveAccess(id,revoked,reason){
  const path=accessPath(id),role='admin';
  const review=await (await request(path,{role})).json();
  assert.equal(review.pending,true);
  const body={version:review.version,requestId:randomUUID(),reason,revoked,confirmed:true};
  for(const other of ['buyer','stranger','support','operator']){
    await request(path,{role:other,expected:403});
    await request(path,{method:'POST',role:other,body,expected:403});
  }
  await request(path,{method:'POST',role,body,headers:{Origin:'https://outside.test'},expected:403});
  const result=await (await request(path,{method:'POST',role,body})).json();
  assert.equal(result.pending,false);
  assert.deepEqual(result.revoked,revoked);
  assert.equal(result.history.length,review.history.length+1);
  await notify(id);
  const repeated=await (await request(path,{role})).json();
  assert.equal(repeated.version,result.version);
  assert.deepEqual(repeated.history,result.history);
}
// A small ISO-BMFF header followed by deterministic media bytes for transport tests.
// The browser scenario separately decodes an actual recording.
function mp4(size, fill) {
  const buffer = Buffer.alloc(size, fill);
  buffer.writeUInt32BE(24,0); buffer.write('ftypisom',4,'ascii'); buffer.writeUInt32BE(0x200,12);
  buffer.write('isommp42',16,'ascii');
  buffer.writeUInt32BE(size-24,24); buffer.write('mdat',28,'ascii');
  return buffer;
}
const file = mp4(chunkSize+117, 0x37), replacement = mp4(137, 0xa2);
const orderPath = id => '/api/service-orders/' + id;
async function request(path, { method='GET', role='operator', body, headers={}, expected=200 }={}) {
  const reqHeaders = { Origin:origin, ...headers };
  if (role) reqHeaders.cookie = sessions.get(role);
  if (body && !Buffer.isBuffer(body)) {
    reqHeaders['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await app.dispatchFetch(origin+path, { method, headers:reqHeaders, body, redirect:'manual' });
  const allowed = Array.isArray(expected)?expected:[expected];
  if (!allowed.includes(res.status)) {
    const message = (res.headers.get('content-type')||'').includes('json') ? await res.text() : '';
    assert.fail(method+' '+path+' ('+role+'): expected '+allowed.join('/')+', got '+res.status+' '+message);
  }
  if(res.status>=400)assert.equal(res.headers.get('location'),null);
  checks++;
  return res;
}
function start(id, version, size, options={}) {
  return request(orderPath(id)+'/video', { method:'POST', body:{ size,type:'video/mp4',version }, expected:201, ...options });
}
async function uploadId(id, version, size) {
  const data = await (await start(id,version,size)).json();
  assert.ok(typeof data.uploadId === 'string' && data.uploadId.length > 0);
  return data.uploadId;
}
function put(id, upload, index, bytes, {headers={},...options}={}) {
  return request(orderPath(id)+'/video', { method:'PUT', body:bytes, ...options, headers:{
    'Content-Type':'application/octet-stream','X-Upload-Id':upload,'X-Chunk-Index':String(index), ...headers } });
}
function publish(id, upload, options={}) {
  return request(orderPath(id)+'/video', { method:'PATCH', body:{uploadId:upload}, ...options });
}
function shareLink(id, version, url, options={}) {
  return request(orderPath(id), {method:'PATCH', body:{action:'video',version,url}, ...options});
}
function media(id, options={}) { return request(orderPath(id)+'/video', {role:'buyer',...options}); }
async function state(id) { return (await request(orderPath(id),{role:'buyer'})).json(); }
// Never navigate to the provider. A copied Criterion URL is a locator, not a credential.
async function checkLink(id,path,target,role='buyer',method='GET'){
  const prefix=orderPath(id)+'/video?link=';
  assert.ok(path.startsWith(prefix));
  assert.match(path.slice(prefix.length),/^[^?#&/]+$/);
  assert.doesNotMatch(decodeURIComponent(path),/https:|example\.test|private-fixture/i);
  const result=await request(path,{role,method,expected:302});
  assert.equal(result.headers.get('location'),target);
  assert.match(result.headers.get('cache-control')||'',/private/);
  assert.match(result.headers.get('cache-control')||'',/no-store/);
  assert.equal(result.headers.get('referrer-policy'),'no-referrer');
  await result.body?.cancel();
}
async function expectBytes(response, data) {
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),data);
}
// Next can frame a streamed response with chunked transfer instead of Content-Length.
function checkDeclaredLength(response, expected) {
  const size = response.headers.get('content-length');
  if (size !== null) assert.equal(Number(size),expected);
}
async function range(header, from, to) {
  const result = await media(videoOrder,{headers:{Range:header},expected:206});
  assert.equal(result.headers.get('content-range'),'bytes '+from+'-'+to+'/'+file.length);
  checkDeclaredLength(result,to-from+1);
  await expectBytes(result,file.subarray(from,to+1));
}

try {
  for (const role of ['buyer','stranger','operator','admin','support']) account(role);
  const documentId = createOrder(videoOrder,{link:legacyLink});
  createOrder('without-video',{video:false}); createOrder('not-paid',{status:'NEW'});
  createOrder('other-paid-order');
  const legacyPath=(await state(videoOrder)).videoUrl;
  await checkLink(videoOrder,legacyPath,legacyLink);
  for(const role of ['stranger','support',null])await request(legacyPath,{role,expected:[401,403,404]});
  await request(legacyPath,{role:'buyer',headers:{Origin:'https://outside.test'},expected:403});
  await request(legacyPath,{role:'buyer',headers:{'Sec-Fetch-Site':'cross-site'},expected:403});
  await media(videoOrder,{expected:404});
  await media(videoOrder,{role:null,expected:401});
  for (const role of ['buyer','stranger','support']) await start(videoOrder,0,file.length,{role,expected:403});
  await start(videoOrder,0,file.length,{role:null,expected:401});
  for (const id of ['without-video','not-paid']) await start(id,0,file.length,{expected:[404,409]});
  await start(videoOrder,0,file.length,{headers:{Origin:'https://outside.test'},expected:403});
  await start(videoOrder,0,file.length,{body:{version:0,type:'text/plain',size:64},expected:[400,415]});
  await start(videoOrder,0,0,{expected:400});
  await start(videoOrder,0,128*chunkSize+1,{expected:[400,413]});
  await start(videoOrder,1,file.length,{expected:409});

  const upload = await uploadId(videoOrder,0,file.length);
  const first = file.subarray(0,chunkSize), tail = file.subarray(chunkSize);
  await put(videoOrder,upload,0,first,{role:'support',expected:403});
  await put(videoOrder,upload,0,first,{role:'admin',expected:404});
  await put('other-paid-order',upload,0,first,{expected:404});
  await put(videoOrder,upload,0,first,{headers:{Origin:'https://outside.test'},expected:403});
  await publish(videoOrder,upload,{headers:{Origin:'https://outside.test'},expected:403});
  await put(videoOrder,upload,0,Buffer.alloc(chunkSize,0),{expected:415});
  await put(videoOrder,upload,0,Buffer.alloc(chunkSize+1),{expected:[400,413]});
  await put(videoOrder,upload,1,tail.subarray(1),{expected:[400,413]});
  await put(videoOrder,upload,2,tail,{expected:[400,409,416]});
  const firstWrite = await put(videoOrder,upload,0,first);
  assert.equal((await firstWrite.json()).ok,true);
  await put(videoOrder,upload,0,first);
  const changedChunk=Buffer.from(first);changedChunk[chunkSize-1]=0;
  await put(videoOrder,upload,0,changedChunk,{expected:409});
  await publish(videoOrder,upload,{expected:409});
  assert.equal((await state(videoOrder)).videoUrl,legacyPath);
  await media(videoOrder,{expected:404});
  await put(videoOrder,upload,1,tail);
  const completed = await (await publish(videoOrder,upload)).json();
  assert.equal(completed.videoFileReady,true); assert.equal(completed.videoUrl,null);
  await request(legacyPath,{role:'buyer',expected:404});
  assert.equal(completed.version,1); assert.equal(completed.complete,true);
  assert.equal((await (await publish(videoOrder,upload)).json()).version,1);
  assert.equal(db.prepare("SELECT count(*) n FROM order_service_events WHERE order_id=? AND action='video'").bind(videoOrder).first().n,1);
  assert.equal((await state(videoOrder)).videoFileReady,true);
  const workspace = await (await request('/api/workspace',{role:'buyer'})).json();
  const summary=workspace.documents.find(doc=>doc.id===documentId).order;
  const {access,videoExpiresAt,videoExpired,...summaryFields}=summary;
  const publishedAt=db.prepare("SELECT created_at FROM order_service_events WHERE order_id=? AND action='video'").bind(videoOrder).first().created_at;
  assert.equal(videoExpiresAt,publishedAt+90*86_400_000);
  assert.equal(videoExpiresAt,completed.videoExpiresAt);
  assert.equal(videoExpired,false);
  assert.deepEqual(access,{contract:true,review:true,video:true,consultation:false,pending:false});
  assert.deepEqual(summaryFields,{
    paid:true,complete:true,paymentStatus:'CONFIRMED',videoReady:true,signatureReady:true,consultationStatus:null,
    snapshot:{name:videoOrder,amount:99900}
  });
  const task = await (await request('/api/admin/tasks/'+videoOrder)).json();
  assert.equal(task.order.videoFileReady,true);
  const sales = await (await request('/api/admin/orders/'+videoOrder,{role:'support'})).json();
  assert.equal(sales.hasVideo,true);
  for (const role of ['buyer','operator','admin']) {
    const result = await media(videoOrder,{role});
    assert.equal(result.headers.get('content-type'),'video/mp4');
    assert.match(result.headers.get('cache-control')||'',/no-store/);
    assert.equal(result.headers.get('accept-ranges'),'bytes');
    assert.equal(result.headers.get('x-content-type-options'),'nosniff');
    checkDeclaredLength(result,file.length);
    await expectBytes(result,file);
  }
  const head = await media(videoOrder,{method:'HEAD'});
  const headWithRange = await media(videoOrder,{method:'HEAD',headers:{Range:'bytes=0-7'}});
  assert.equal(headWithRange.headers.get('content-range'),null);
  const etag = head.headers.get('etag');
  assert.ok(etag);
  const cachedRange = await media(videoOrder,{headers:{Range:'bytes=0-6','If-Range':etag},expected:206});
  await expectBytes(cachedRange,file.subarray(0,7));
  checkDeclaredLength(head,file.length);
  await expectBytes(headWithRange,Buffer.alloc(0));
  await expectBytes(head,Buffer.alloc(0));
  for (const role of ['stranger','support']) {
    await media(videoOrder,{role,headers:{Range:'bytes=0-63'},expected:404});
    await media(videoOrder,{role,method:'HEAD',expected:404});
  }
  await media(videoOrder,{headers:{Origin:'https://outside.test'},expected:403});
  await media(videoOrder,{headers:{'Sec-Fetch-Site':'cross-site'},expected:403});
  await range('bytes=0-0',0,0);
  await range('bytes='+String(chunkSize-3)+'-'+String(chunkSize+3),chunkSize-3,chunkSize+3);
  await range('bytes=-11',file.length-11,file.length-1);
  await range('bytes='+chunkSize+'-',chunkSize,file.length-1);
  const outside = await media(videoOrder,{headers:{Range:'bytes='+file.length+'-'},expected:416});
  assert.equal(outside.headers.get('content-range'),'bytes */'+file.length);

  // The pending replacement must not disrupt playback of the last published revision.
  const second = await uploadId(videoOrder,1,replacement.length);
  await put(videoOrder,second,0,replacement);
  await expectBytes(await media(videoOrder),file);
  db.prepare(`CREATE TRIGGER test_video_audit_failure BEFORE INSERT ON order_service_events
    WHEN NEW.action='video' BEGIN SELECT RAISE(ABORT,'synthetic test rollback'); END`).run();
  try { await publish(videoOrder,second,{expected:500}); }
  finally { db.prepare('DROP TRIGGER test_video_audit_failure').run(); }
  assert.equal((await state(videoOrder)).version,1);
  await expectBytes(await media(videoOrder),file);
  assert.equal((await (await publish(videoOrder,second)).json()).version,2);
  const resumed = await media(videoOrder,{headers:{Range:'bytes=0-6','If-Range':etag},expected:200});
  assert.notEqual(resumed.headers.get('etag'),etag);
  await expectBytes(resumed,replacement);
  await request(orderPath(videoOrder)+'/video?v=1',{role:'buyer',headers:{Range:'bytes=0-7'},expected:404});
  const newPart=await request(orderPath(videoOrder)+'/video?v=2',{role:'buyer',headers:{Range:'bytes=0-7'},expected:206});
  await expectBytes(newPart,replacement.subarray(0,8));

  const stale = await uploadId(videoOrder,2,replacement.length);
  await put(videoOrder,stale,0,replacement);
  // A signature upload is an independent fulfillment operation and advances the same revision.
  await request(orderPath(videoOrder)+'/signature',{method:'PUT',headers:{'Content-Type':'application/pdf','X-Order-Version':'2'},
    body:Buffer.from('%PDF-1.7 synthetic')});
  await publish(videoOrder,stale,{expected:[404,409]});
  await expectBytes(await media(videoOrder),replacement);

  // Updating the signature must not invalidate a player showing the same file.
  await expectBytes(await request(orderPath(videoOrder)+'/video?v=2',{role:'buyer'}),replacement);
  const beforeRefund = await uploadId(videoOrder,3,replacement.length);
  await put(videoOrder,beforeRefund,0,replacement);
  await expectBytes(await media(videoOrder),replacement);
  // Two operators can stage different versions simultaneously. Only one publication wins.
  const competing = 'other-paid-order', otherFile = mp4(67,0x82);
  const a = await uploadId(competing,0,replacement.length);
  const b = (await (await start(competing,0,otherFile.length,{role:'admin'})).json()).uploadId;
  await put(competing,a,0,replacement);
  await put(competing,b,0,otherFile,{role:'admin'});
  const winners = await Promise.all([publish(competing,a,{expected:[200,409]}),publish(competing,b,{role:'admin',expected:[200,409]})]);
  assert.deepEqual(winners.map(r=>r.status).sort(),[200,409]);
  assert.equal((await state(competing)).version,1);
  await expectBytes(await media(competing),winners[0].status===200?replacement:otherFile);

  const link='https://media.example.test/share/review?access=private-fixture#video';
  const version=(await state(videoOrder)).version;
  await shareLink(videoOrder,version,link,{role:null,expected:401});
  await shareLink(videoOrder,version,link,{role:'buyer',expected:403});
  for (const role of ['stranger','support']) await shareLink(videoOrder,version,link,{role,expected:404});
  await shareLink(videoOrder,version,link,{headers:{Origin:'https://outside.test'},expected:403});
  for (const id of ['without-video','not-paid']) await shareLink(id,0,link,{expected:404});
  for (const url of ['http://media.example.test/video','https://user:pass@media.example.test/video',
    'https:relative.example','https://media.example.test/part\nnext']) {
    await shareLink(videoOrder,version,url,{expected:400});
  }
  await shareLink(videoOrder,version-1,link,{expected:409});
  await expectBytes(await media(videoOrder),replacement);

  // Old clients may still submit the retired action. It cannot change the
  // published file or interfere with a pending upload, even for an admin.
  for(const role of ['operator','admin'])await shareLink(videoOrder,version,link,{role,expected:409});
  assert.equal((await state(videoOrder)).version,version);
  await expectBytes(await media(videoOrder),replacement);
  assert.equal(db.prepare('SELECT count(*) n FROM order_video_chunks WHERE upload_id=?').bind(beforeRefund).first().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM order_service_events WHERE order_id=? AND actor='admin' AND action='video'").bind(videoOrder).first().n,0);
  const published=await (await publish(videoOrder,beforeRefund)).json();
  assert.equal(published.version,version+1);
  assert.equal(published.videoFileReady,true);
  assert.equal(published.videoUrl,null);
  assert.equal(db.prepare('SELECT count(*) n FROM order_video_chunks WHERE upload_id=?').bind(second).first().n,0);
  await request(orderPath(videoOrder)+'/video?v=2',{role:'buyer',expected:404});
  await request(legacyPath,{role:'buyer',expected:404});
  await expectBytes(await media(videoOrder),replacement);
  await expectBytes(await media(competing),winners[0].status===200?replacement:otherFile);
  // A cached player and a direct download both lose access at the first unallocated refund.
  const textPath='/api/documents/'+documentId+'/export?format=txt';
  db.prepare('UPDATE documents SET body=? WHERE id=?').bind(JSON.stringify({
    id:documentId,title:'Fixture',kind:'services',sections:[{id:'term',title:'Term',content:'SYNTHETIC_KEEP_CONTRACT'}],
  }),documentId).run();
  const savedLink=orderPath(videoOrder)+'/video?v='+published.version;
  await expectBytes(await request(savedLink,{role:'buyer'}),replacement);
  await expectBytes(await request(savedLink+'&download=1',{role:'buyer'}),replacement);
  const unfinished=await uploadId(videoOrder,published.version,replacement.length);
  await put(videoOrder,unfinished,0,replacement);
  async function closedVideo(){
    for(const role of ['buyer','operator','admin']){
      await media(videoOrder,{role,expected:404});
      await request(savedLink,{role,method:'HEAD',expected:404});
      await request(savedLink,{role,headers:{Range:'bytes=0-7'},expected:404});
      await request(savedLink+'&download=1',{role,expected:404});
    }
    const card=await state(videoOrder);
    assert.equal(card.videoFileReady,false);
    assert.equal(card.videoUrl,null);
    await publish(videoOrder,unfinished,{expected:[403,404,409]});
    await shareLink(videoOrder,card.version,legacyLink,{expected:[403,404,409]});
    return card;
  }
  await notify(videoOrder);
  const suspended=await closedVideo();
  assert.equal(suspended.paid,true);
  assert.equal(suspended.access.pending,true);
  assert.equal(suspended.signatureReady,false);
  await request(textPath,{role:'buyer',expected:402});
  await request(orderPath(videoOrder)+'/signature',{role:'buyer',expected:404});
  await request(orderPath(videoOrder)+'/document',{role:'operator',expected:[403,404]});

  await resolveAccess(videoOrder,['video'],'Возвращена стоимость видеоразбора');
  const preserved=await closedVideo();
  assert.deepEqual(preserved.access,{contract:true,review:true,video:false,consultation:false,pending:false});
  assert.equal(preserved.signatureReady,true);
  assert.match(await (await request(textPath,{role:'buyer'})).text(),/SYNTHETIC_KEEP_CONTRACT/);
  await expectBytes(await request(orderPath(videoOrder)+'/signature',{role:'buyer'}),Buffer.from('%PDF-1.7 synthetic'));
  const partialSummary=(await (await request('/api/workspace',{role:'buyer'})).json())
    .documents.find(doc=>doc.id===documentId).order;
  assert.equal(partialSummary.signatureReady,true);
  assert.equal(partialSummary.videoReady,false);
  assert.equal(db.prepare('SELECT count(*) n FROM order_video_chunks WHERE upload_id=?').bind(beforeRefund).first().n,1);

  // The same partial amount can cover a different service. The video remains
  // playable if only the review has been refunded.
  await notify(competing);
  await media(competing,{expected:404});
  await resolveAccess(competing,['review'],'Возвращена стоимость проверки договора');
  const keptVideo=await state(competing);
  assert.deepEqual(keptVideo.access,{contract:true,review:false,video:true,consultation:false,pending:false});
  assert.equal(keptVideo.signatureReady,false);
  assert.equal(keptVideo.videoFileReady,true);
  await request(orderPath(competing)+'/signature',{role:'buyer',expected:404});
  await expectBytes(await media(competing),winners[0].status===200?replacement:otherFile);

  // Fulfillment receipts survive removal of the stored PDF and media pointer.
  const stored=db.prepare('SELECT signature_file,video_upload_id FROM payment_orders WHERE id=?').bind(videoOrder).first();
  assert.equal(preserved.complete,true);
  db.prepare('UPDATE payment_orders SET signature_file=NULL,video_upload_id=NULL WHERE id=?').bind(videoOrder).run();
  const afterExpiry=await state(videoOrder);
  assert.equal(afterExpiry.signatureReady,false);
  assert.equal(afterExpiry.videoFileReady,false);
  assert.equal(afterExpiry.complete,true);
  db.prepare('UPDATE payment_orders SET signature_file=?,video_upload_id=? WHERE id=?')
    .bind(stored.signature_file,stored.video_upload_id,videoOrder).run();
  await notify(videoOrder,'REFUNDED');
  await notify(videoOrder);
  const final=await closedVideo();
  assert.equal(final.paid,false);
  assert.equal(final.paymentStatus,'REFUNDED');
  await request(textPath,{role:'buyer',expected:402});
  await request(orderPath(videoOrder)+'/signature',{role:'buyer',expected:404});
  const refunded=(await (await request('/api/workspace',{role:'buyer'})).json())
    .documents.find(doc=>doc.id===documentId).order;
  assert.equal(refunded.videoReady,false);
  assert.equal(refunded.signatureReady,false);
  assert.equal(refunded.complete,false);
  // Old links remain available but cannot be edited or replaced with another link.
  const linkOrder='links-only';
  const linkDoc=createOrder(linkOrder,{link});
  const linked=await state(linkOrder);
  assert.equal(linked.complete,true);
  assert.equal(linked.videoFileReady,false);
  assert.doesNotMatch(JSON.stringify(linked),/media\.example\.test|private-fixture/);
  const linkedSummary=(await (await request('/api/workspace',{role:'buyer'})).json())
    .documents.find(doc=>doc.id===linkDoc).order;
  assert.equal(linkedSummary.videoReady,true);
  assert.equal(linkedSummary.videoExpiresAt,null);
  assert.equal(linkedSummary.videoExpired,false);
  await checkLink(linkOrder,linked.videoUrl,link);
  await checkLink(linkOrder,linked.videoUrl,link,'admin');
  for(const role of ['stranger','support',null])await request(linked.videoUrl,{role,expected:[401,403,404]});
  await checkLink(linkOrder,linked.videoUrl,link,'buyer','HEAD');
  for(const suffix of ['x','&link=other','&clip='+randomUUID(),'&v=0','&download=1'])
    await request(linked.videoUrl+suffix,{role:'buyer',expected:404});
  const secondLinkOrder='other-link';
  createOrder(secondLinkOrder,{link});
  await request(linked.videoUrl.replace(orderPath(linkOrder),orderPath(secondLinkOrder)),{role:'buyer',expected:404});
  const secondPath=(await state(secondLinkOrder)).videoUrl;
  await checkLink(secondLinkOrder,secondPath,link);
  db.prepare('UPDATE payment_orders SET video_url=? WHERE id=?').bind(legacyLink,secondLinkOrder).run();
  await request(secondPath,{role:'buyer',expected:404});
  // Neither credentials nor a non-HTTPS destination in imported data can be shared.
  for(const unsafe of ['http://media.example.test/old','https://user:pass@media.example.test/old']){
    db.prepare('UPDATE payment_orders SET video_url=? WHERE id=?').bind(unsafe,secondLinkOrder).run();
    assert.equal((await state(secondLinkOrder)).videoUrl,null);
    await request(secondPath,{role:'buyer',expected:404});
  }
  await shareLink(linkOrder,linked.version,legacyLink,{expected:409});
  assert.equal((await state(linkOrder)).version,linked.version);
  await checkLink(linkOrder,linked.videoUrl,link);
  db.prepare("UPDATE payment_orders SET status='PARTIAL_REFUNDED' WHERE id=?").bind(linkOrder).run();
  await request(linked.videoUrl,{role:'buyer',expected:404});
  assert.equal((await state(linkOrder)).videoUrl,null);
  db.prepare("INSERT INTO refund_access(order_id,version,pending,revoked,updated_at,rule_version) VALUES(?,2,0,'[\"review\"]',?,1)")
    .bind(linkOrder,now).run();
  await checkLink(linkOrder,(await state(linkOrder)).videoUrl,link);
  db.prepare("UPDATE refund_access SET revoked='[\"video\"]' WHERE order_id=?").bind(linkOrder).run();
  await request(linked.videoUrl,{role:'buyer',expected:404});
  assert.equal((await state(linkOrder)).videoUrl,null);
  db.prepare("UPDATE payment_orders SET status='REFUNDED' WHERE id=?").bind(linkOrder).run();
  for(const role of ['buyer','operator','admin'])await request(linked.videoUrl,{role,expected:404});
  assert.equal((await state(linkOrder)).videoUrl,null);
  assert.doesNotMatch(app.logs(),/media\.example\.test|private-fixture|private\.example\.test/);
  console.log('Private order video passed:',checks,'HTTP checks for files and links, atomic replacement, playback, ranges, paid access and retries.');
} finally { await app.dispose(); }
