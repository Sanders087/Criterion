import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {VIDEO_CHUNK_BYTES} from '../lib/criterion/video-limits.ts';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test',owner='buyer',actor='reviewer',other='unrelated';
const day=86_400_000,accessPeriod=90*day,now=Date.now(),paid=now-240*day;
const external='https://video.example.test/review?token=PRIVATE_VIDEO_EXPIRY#start';
const pack=packageById('video'),offer=JSON.stringify({...pack,contents:packageContents(pack),terms:['Fixture']});
const sample=await readFile(new URL('./fixtures/circle.mp4',import.meta.url));
const outbound=[],cookies=new Map();
const app=await createTestApp({
  bindings:{CRITERION_REVIEWER_ID:actor,CRITERION_ORDER_OPERATORS:actor},
  fetchMock:{dispatch(request){outbound.push(request.method);throw new Error('No external transports');}},
});
const db=app.database();
let checks=0;
function account(id){
  const token=randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at)
    VALUES(?,?,'fixture','fixture','fixture',?,?)`).bind(id,id+'@example.test',paid,paid).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}

function event(order,action,at){
  db.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)')
    .bind(randomUUID(),order.id,actor,action,at).run();
}
function purchase({link=false,review=false}={}){
  const id=randomUUID(),doc=makeContract('services','form','Синтетический договор');
  const at=new Date(paid).toISOString();
  doc.stage='review';
  doc.sections=[{id:'term',title:'Предмет',content:'Сопровождение программы.'}];
  doc.versions.push(snapshot(doc,'Договор'));
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,'paid','video')`).bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),at,at).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,
    package_snapshot,signature_file,video_url,fulfillment_revision) VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?,?,?,1)`)
    .bind(id,doc.id,owner,doc.id,pack.amount,paid,now,offer,Buffer.from('fixture'),link?external:null).run();
  if(review)db.prepare(`INSERT INTO order_reviews(order_id,reviewer_id,state,paid_at,due_at,submitted_at,version_number,snapshot)
    VALUES(?,?,'issued',?,?,?,1,?)`).bind(id,actor,paid,paid+2*day,paid+5,
      JSON.stringify({number:1,at,title:doc.title,sections:doc.sections})).run();
  const path='/api/service-orders/'+id;
  return {id,doc:doc.id,path,video:path+'/video'};
}

// Imported material can predate the per-upload timestamp. A migration receipt
// alone is not evidence that the file or link was actually issued on that day.
function file(order,{published=null,expires=null,seq=0}={}){
  const id=randomUUID(),bytes=Buffer.alloc(64,seq+17);
  db.prepare(`INSERT INTO order_video_uploads(id,order_id,actor,version,size,mime,created_at,circle,published_at,duration_ms,expires_at)
    VALUES(?,?,?,0,?,'video/mp4',?,?,?,?,?)`)
    .bind(id,order.id,actor,bytes.length,paid+10,seq?1:0,published,seq?1200:null,expires).run();
  db.prepare('INSERT INTO order_video_chunks VALUES(?,0,?)').bind(id,bytes).run();
  db.prepare('UPDATE payment_orders SET video_upload_id=? WHERE id=?').bind(id,order.id).run();
  if(seq)db.prepare(`INSERT INTO order_messages(order_id,seq,author,kind,created_at,video_id,text)
    VALUES(?,?,'system','video',?,?,'Видео выдано')`).bind(order.id,seq,published,id).run();
  return {id,bytes,path:order.video+'?clip='+id};
}

async function request(path,{who=owner,method='GET',expected=200,headers={},body}={}){
  assert.ok(path.startsWith('/api/'),'only local application paths are allowed');
  const raw=Buffer.isBuffer(body);
  const response=await app.dispatchFetch(origin+path,{
    method,redirect:'manual',headers:{origin,cookie:cookies.get(who)||'',
      'content-type':raw?'application/octet-stream':'application/json',...headers},
    body:raw?body:JSON.stringify(body),
  });
  assert.equal(response.status,expected,method+' '+path+' as '+who);
  checks++;
  if(expected===302){
    assert.equal(response.headers.get('location'),external);
    assert.equal(response.headers.get('referrer-policy'),'no-referrer');
    assert.match(response.headers.get('cache-control')||'',/no-store/);
    await response.body?.cancel();
    return;
  }
  assert.equal(response.headers.get('location'),null);
  if(expected>=400){
    assert.doesNotMatch(response.headers.get('content-type')||'',/^video\//);
    assert.doesNotMatch(await response.text(),/PRIVATE_VIDEO_EXPIRY|video\.example\.test/);
    return;
  }
  if(response.headers.get('content-type')?.startsWith('video/'))return Buffer.from(await response.arrayBuffer());
  const data=await response.json();
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_VIDEO_EXPIRY|video\.example\.test/);
  return data;
}
const summaries=async()=>new Map((await request('/api/workspace')).documents.map(doc=>[doc.id,doc.order]));
async function closed(path){
  for(const who of [owner,actor]){
    await request(path,{who,expected:404});
    await request(path,{who,method:'HEAD',expected:404});
    await request(path,{who,headers:{range:'bytes=0-5'},expected:404});
    await request(path+(path.includes('?')?'&':'?')+'download=1',{who,expected:404});
  }
}
function expired(order,at){
  assert.equal(order.videoExpiresAt,at);
  assert.equal(order.videoExpired,true);
  assert.equal(order.access.video,true);
  assert.equal(order.complete,true);
  if('videoReady' in order)assert.equal(order.videoReady,false);
  else{
    assert.equal(order.videoFileReady,false);
    assert.equal(order.videoUrl,null);
  }
}
function revoked(order){
  assert.equal(order.access.video,false);
  assert.equal(order.videoExpired,undefined);
  assert.equal(order.videoExpiresAt,undefined);
  if('videoReady' in order)assert.equal(order.videoReady,false);
  else{
    assert.equal(order.videoFileReady,false);
    assert.equal(order.videoUrl,null);
  }
}
async function replace(order){
  const version=(await request(order.path)).version;
  const {uploadId}=await request(order.video,{who:actor,method:'POST',expected:201,body:{size:sample.length,type:'video/mp4',version}});
  for(let offset=0;offset<sample.length;offset+=VIDEO_CHUNK_BYTES)await request(order.video,{
    who:actor,method:'PUT',headers:{'x-upload-id':uploadId,'x-chunk-index':String(offset/VIDEO_CHUNK_BYTES)},
    body:sample.subarray(offset,offset+VIDEO_CHUNK_BYTES),
  });
  // Keep the upload distinct from publication even on a very fast test server.
  db.prepare('UPDATE order_video_uploads SET created_at=created_at-60000 WHERE id=?').bind(uploadId).run();
  const publish=()=>request(order.video,{who:actor,method:'PATCH',body:{uploadId}});
  const before=Date.now(),published=await publish(),after=Date.now();
  assert.equal(published.version,version+1);
  assert.equal(published.videoFileReady,true);
  assert.ok(!published.videoExpired);
  const receipt=db.prepare('SELECT created_at,published_at,expires_at FROM order_video_uploads WHERE id=?').bind(uploadId).first();
  const eventAt=db.prepare("SELECT max(created_at) AS at FROM order_service_events WHERE order_id=? AND action='video'").bind(order.id).first().at;
  // The HTTP server and test runner are separate processes. Only this wall-clock
  // comparison needs a tolerance on Windows. The persisted times must match exactly.
  const skew=process.platform==='win32'?32:0;
  assert.ok(eventAt>=before-skew&&eventAt<=after+skew);
  assert.ok(receipt.published_at>receipt.created_at);
  assert.equal(receipt.published_at,eventAt);
  assert.equal(receipt.expires_at,eventAt+accessPeriod);
  assert.equal(published.videoExpiresAt,receipt.expires_at);
  assert.equal((await publish()).videoExpiresAt,receipt.expires_at,'replaying publication cannot prolong access');
  return uploadId;
}

// Verify the order, document, access-poll, staff and summary views agree. No
// download or redirect may be revived by refreshing a different surface.
async function expiredEverywhere(order,expiresAt){
  expired(await request(order.path),expiresAt);
  expired((await request('/api/documents/'+order.doc)).order,expiresAt);
  expired((await request('/api/documents/'+order.doc+'?access=1')).order,expiresAt);
  expired((await request('/api/admin/tasks/'+order.id,{who:actor})).order,expiresAt);
  expired((await summaries()).get(order.doc),expiresAt);
}

try{
  for(const person of [owner,actor,other])account(person);
  const old=now-120*day,recent=now-2*day;
  const legacy=purchase({link:true}),imported=purchase();
  const importedFile=file(imported);
  for(const order of [legacy,imported]){
    event(order,'video_recorded',old);
    const card=await request(order.path);
    assert.ok(card.complete&&card.access.video&&!card.videoExpired);
    assert.equal(card.videoExpiresAt??null,null);
    assert.equal((await summaries()).get(order.doc).videoReady,true);
  }
  const link=(await request(legacy.path)).videoUrl;
  await request(link,{expected:302});
  await request(link,{who:other,expected:404});
  assert.deepEqual(await request(imported.video),importedFile.bytes);

  // Delivery, not upload, payment, the migration receipt or an order edit,
  // defines the clock. Test both sides of the same access window.
  const linkWithDate=purchase({link:true}),fileWithDate=purchase();
  const recording=file(fileWithDate);
  for(const order of [linkWithDate,fileWithDate]){
    event(order,'video',old);
    event(order,'video',recent);
    const current=await request(order.path);
    assert.equal(current.videoExpiresAt,recent+accessPeriod);
    assert.ok(!current.videoExpired);
  }
  const datedLink=(await request(linkWithDate.path)).videoUrl;
  await request(datedLink,{expected:302});
  assert.deepEqual(await request(fileWithDate.video+'?download=1'),recording.bytes);
  for(const order of [linkWithDate,fileWithDate]){
    db.prepare("DELETE FROM order_service_events WHERE order_id=? AND action='video' AND created_at=?")
      .bind(order.id,recent).run();
    event(order,'video_recorded',now);
    event(order,'signature',now);
    await expiredEverywhere(order,old+accessPeriod);
  }
  await closed(datedLink);
  await closed(fileWithDate.video);
  await closed(fileWithDate.video+'?v=1');
  assert.equal(db.prepare('SELECT video_url FROM payment_orders WHERE id=?').bind(linkWithDate.id).first().video_url,external);
  assert.equal(db.prepare('SELECT length(bytes) size FROM order_video_chunks WHERE upload_id=?').bind(recording.id).first().size,64);
  const done=await request('/api/admin/tasks?stage=done',{who:actor});
  assert.ok(done.items.some(row=>row.id===linkWithDate.id));
  assert.ok(done.items.some(row=>row.id===fileWithDate.id));

  // Each message has its own clock, independent of the current order asset.
  const thread=purchase({review:true});
  const first=file(thread,{seq:1,published:old,expires:old+accessPeriod});
  const latest=file(thread,{seq:2,published:recent,expires:recent+accessPeriod});
  event(thread,'video',old);
  event(thread,'video',recent);
  const chatPath=thread.path+'/messages?version=0';
  for(const who of [owner,actor]){
    const chat=await request(chatPath,{who});
    assert.equal(chat.status,'complete');
    assert.equal(chat.items.length,2);
    assert.equal(chat.items[0].video,undefined);
    assert.equal(chat.items[0].videoExpired,true);
    assert.equal(chat.items[1].video.id,latest.id);
    assert.equal(chat.items[1].video.expiresAt,recent+accessPeriod);
    assert.equal(chat.updatedOrder.videoExpiresAt,recent+accessPeriod);
    assert.deepEqual(await request(latest.path,{who}),latest.bytes);
  }
  await closed(first.path);
  assert.deepEqual(await request(thread.video,{headers:{Range:'bytes=0-5'},expected:206}),latest.bytes.subarray(0,6));
  await request(latest.path,{who:other,expected:404});

  // Simulate time passing while a client retains all previously issued URLs.
  db.prepare('UPDATE order_video_uploads SET expires_at=? WHERE id=?').bind(now-1,latest.id).run();
  await expiredEverywhere(thread,now-1);
  await closed(latest.path);
  await closed(thread.video);
  await closed(thread.video+'?v=1');
  const elapsed=await request(chatPath);
  expired(elapsed.updatedOrder,now-1);
  assert.ok(elapsed.items.every(item=>item.videoExpired&&!item.video));
  assert.equal(db.prepare('SELECT count(*) n FROM order_messages WHERE order_id=?').bind(thread.id).first().n,2);

  // A fresh publication gives its own 90 days without extending previous clips.
  const fresh=await replace(thread);
  await closed(first.path);
  await closed(latest.path);
  const renewed=await request(chatPath);
  assert.equal(renewed.items.length,3);
  assert.ok(renewed.items.slice(0,2).every(m=>m.videoExpired&&!m.video));
  assert.equal(renewed.items[2].video.id,fresh);
  assert.equal(renewed.items[2].video.expiresAt,renewed.updatedOrder.videoExpiresAt);
  assert.ok((await request(thread.video+'?clip='+fresh+'&download=1')).length>0);
  assert.equal(db.prepare('SELECT count(*) n FROM order_video_chunks WHERE upload_id IN (?,?)').bind(first.id,latest.id).first().n,2);

  // Publish a regular file on an older order, then exercise the stored expiry.
  const newFile=await replace(linkWithDate);
  await closed(datedLink);
  assert.deepEqual(await request(linkWithDate.video),sample);
  db.prepare('UPDATE order_video_uploads SET expires_at=? WHERE id=?').bind(now-1,newFile).run();
  await expiredEverywhere(linkWithDate,now-1);
  await closed(linkWithDate.video);

  // Refunds remove video permissions and expiry metadata, but not the chat.
  db.prepare("UPDATE payment_orders SET status='REFUNDED' WHERE id=?").bind(thread.id).run();
  revoked(await request(thread.path));
  revoked((await summaries()).get(thread.doc));
  const history=await request(chatPath);
  assert.equal(history.status,'refunded');
  assert.equal(history.items.length,3);
  assert.ok(history.items.every(m=>!m.video&&!m.videoExpired));
  await closed(thread.video+'?clip='+fresh);

  // Even a completed order must remain reachable until the video expires.
  const outside=purchase({review:true});
  file(outside,{seq:1,published:recent,expires:recent+accessPeriod});
  event(outside,'video',recent);
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<205)
    INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at)
    SELECT 'filler-'||i,?,'Новый договор','services','review','{}',?,? FROM n`)
    .bind(owner,new Date(now).toISOString(),new Date(now).toISOString()).run();
  const docs=await summaries();
  assert.ok(docs.get(outside.doc)?.videoReady);
  assert.equal(docs.get(outside.doc).videoExpiresAt,recent+accessPeriod);
  assert.equal((await request('/api/workspace',{who:other})).documents.length,0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().results,[]);
  assert.deepEqual(outbound,[]);
  assert.doesNotMatch(app.logs(),/PRIVATE_VIDEO_EXPIRY|video\.example\.test/);
  console.log('Video expiry passed:',checks,'HTTP checks for legacy links, files, clip history, 90-day publication windows, replacement, refunds and older orders.');
}finally{
  await app.dispose();
}
