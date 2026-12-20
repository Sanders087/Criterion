import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {VIDEO_CHUNK_BYTES as chunkSize} from '../lib/criterion/video-limits.ts';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test',owner='customer',actor='andrey';
const denied=[401,403,404,409],invalid=[400,413,415,422],strangers=['admin2','operator2','support','other',null];
const [short,webm,mov,s89,s90,s91,silent,mark]=await Promise.all([
  'circle.mp4','circle.webm','circle.mov','circle-89.mp4','circle-90.mp4','circle-91.mp4',
  'circle-silent.mp4','review-test.png',
].map(name=>readFile(new URL('./fixtures/'+name,import.meta.url))));
const outbound=[];
const app=await createTestApp({
  bindings:{CRITERION_REVIEWER_ID:actor,CRITERION_ADMIN_IDS:'admin2',CRITERION_SUPPORT_IDS:'support',
    CRITERION_ORDER_OPERATORS:'operator2',CRITERION_REVIEW_MARK_BASE64:mark.toString('base64')},
  fetchMock:{dispatch(req){outbound.push(new URL(req.url).origin);throw new Error('No external providers expected');}},
});
const db=app.database(),cookies=new Map(),now=Date.now();
let checks=0;
const hash=value=>createHash('sha256').update(value).digest('hex');
function account(id){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(hash(token),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}
const grant=()=>db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'operator')").bind(actor).run();
function purchase({user=owner,packageId='video',link=null}={}){
  const id=randomUUID(),pack=packageById(packageId);
  const doc=makeContract('services','form','PRIVATE_CIRCLE_TITLE');
  doc.revision=1;
  doc.stage='review';
  doc.sections=[{id:'term',title:'Срок',content:'Срок выполнения — три дня.'}];
  doc.versions.push(snapshot(doc,'PRIVATE_CIRCLE_VERSION'));
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'paid',?)`).bind(doc.id,user,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,packageId).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot,video_url)
    VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?,?)`).bind(id,doc.id,user,doc.id,pack.amount,now,now,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Synthetic terms']}),link).run();
  db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)').bind(id,now,now+172800000).run();
  if(user.startsWith('guest:'))db.prepare('INSERT INTO checkout_emails(order_id,account_id,email) VALUES(?,?,?)')
    .bind(id,owner,owner+'@example.test').run();
  return {id,user,documentId:doc.id};
}
const eventCount=order=>db.prepare("SELECT count(*) n FROM order_service_events WHERE order_id=? AND action='video'").bind(order.id).first().n;
const chunkCount=id=>db.prepare('SELECT count(*) n FROM order_video_chunks WHERE upload_id=?').bind(id).first().n;
const version=order=>db.prepare('SELECT fulfillment_revision AS rev FROM payment_orders WHERE id=?').bind(order.id).first().rev;

async function request(order,path,{method='GET',who=actor,body,headers={},status=200}={}){
  const url=origin+'/api/service-orders/'+order.id+path,raw=Buffer.isBuffer(body);
  const response=await app.dispatchFetch(url,{method,redirect:'manual',headers:{
    origin,cookie:cookies.get(who)||'','content-type':raw?'application/octet-stream':'application/json',...headers,
  },body:raw?body:JSON.stringify(body)});
  checks++;
  assert.ok([status].flat().includes(response.status),method+' '+path+' as '+who+' returned '+response.status+', expected '+status);
  if(response.status===302){
    assert.match(response.headers.get('cache-control')||'',/private/);
    assert.match(response.headers.get('cache-control')||'',/no-store/);
    assert.equal(response.headers.get('referrer-policy'),'no-referrer');
    await response.body?.cancel();
    return response.headers.get('location');
  }
  assert.equal(response.headers.get('location'),null);
  if(response.status===416){
    assert.match(response.headers.get('content-range')||'',/^bytes \*\/\d+$/);
    assert.equal((await response.arrayBuffer()).byteLength,0);
    return;
  }
  if(!response.ok){
    assert.doesNotMatch(response.headers.get('content-type')||'',/^video\//);
    assert.doesNotMatch(await response.text(),/PRIVATE_|@example\.test|ftyp|ffmpeg|moov atom/i);
    return;
  }
  if(response.status===204)return;
  if((method==='GET'||method==='HEAD')&&path.startsWith('/video')){
    assert.match(response.headers.get('cache-control')||'',/private/);
    assert.match(response.headers.get('cache-control')||'',/no-store/);
    assert.equal(response.headers.get('content-type'),'video/mp4');
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    assert.equal(response.headers.get('accept-ranges'),'bytes');
    const disposition=response.headers.get('content-disposition')||'';
    assert.match(disposition,path.includes('download=1')?/^attachment;.*\.mp4/i:/^inline/i);
    return response;
  }
  return response.json();
}
const submit=order=>request(order,'/review',{who:order.user,method:'POST',body:{number:1,revision:1,requestId:randomUUID()}});
const take=order=>request(order,'/review',{method:'PATCH',body:{action:'start'}});
const state=order=>request(order,'',{who:order.user});
const messages=(order,who=order.user)=>request(order,'/messages',{who});
const cards=async(order,who)=>(await messages(order,who)).items.filter(item=>item.kind==='video'&&item.video);
const start=(order,file,type='video/mp4',options={})=>request(order,'/video',{method:'POST',status:201,
  body:{version:version(order),circle:true,size:file.length,type},...options});
const put=(order,id,bytes,index=0,{headers,...options}={})=>request(order,'/video',{method:'PUT',body:bytes,
  headers:{'x-upload-id':id,'x-chunk-index':String(index),...headers},...options});
const publish=(order,id,options={})=>request(order,'/video',{method:'PATCH',body:{uploadId:id},...options});
const cancel=(order,id,{headers,...options}={})=>request(order,'/video',{method:'DELETE',status:[200,204],
  headers:{'x-upload-id':id,...headers},...options});
const read=(order,id,{download=false,...options}={})=>request(order,'/video?clip='+id+(download?'&download=1':''),
  {who:order.user,...options});
async function upload(order,file,type){
  const {uploadId:id}=await start(order,file,type);
  for(let offset=0;offset<file.length;offset+=chunkSize)
    await put(order,id,file.subarray(offset,offset+chunkSize),offset/chunkSize);
  return id;
}
async function clipCard(order,id,duration){
  const customer=await cards(order);
  assert.deepEqual(customer,await cards(order,actor));
  const matching=customer.filter(item=>item.video.id===id);
  assert.equal(matching.length,1,'one chat card per published recording');
  const {at,video}=matching[0];
  assert.ok(Number.isSafeInteger(video.durationMs)&&video.durationMs>0&&video.durationMs<=90000);
  if(duration)assert.ok(Math.abs(video.durationMs-duration*1000)<=250,
    'expected '+duration+' seconds, got '+video.durationMs+' ms');
  assert.ok(Number.isSafeInteger(video.expiresAt)&&video.expiresAt>at);
}
async function verifyFile(order,id){
  const inline=await read(order,id);
  const bytes=Buffer.from(await inline.arrayBuffer());
  assert.equal(bytes.toString('ascii',4,8),'ftyp');
  assert.ok(bytes.includes('vide')&&bytes.includes('soun'),'normalized MP4 needs both tracks');
  const download=await read(order,id,{download:true});
  assert.equal(hash(Buffer.from(await download.arrayBuffer())),hash(bytes));
  const head=await read(order,id,{method:'HEAD',who:actor});
  assert.equal(head.headers.get('etag'),inline.headers.get('etag'));
  assert.equal((await head.arrayBuffer()).byteLength,0);
  const part=await read(order,id,{headers:{range:'bytes=5-30'},status:206});
  assert.equal(part.headers.get('content-range'),'bytes 5-30/'+bytes.length);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()),bytes.subarray(5,31));
  await read(order,id,{headers:{range:'bytes='+bytes.length+'-'},status:416});
  return hash(bytes);
}
async function denyReads(order,id,who){
  await read(order,id,{who,status:denied,method:'HEAD'});
  await read(order,id,{who,status:denied,download:true});
  await read(order,id,{who,status:denied,headers:{range:'bytes=0-5'}});
}

try{
  for(const person of [actor,owner,...strangers.filter(Boolean)])account(person);
  grant();
  const link='https://video.example.test/review?token=PRIVATE_CIRCLE_LINK';
  const order=purchase(),other=purchase({link}),consultation=purchase({packageId:'consultation'});
  const foreign={headers:{origin:'https://outside.test'},status:403};
  await start(order,short,'video/mp4',{status:denied});
  for(const target of [order,other,consultation])await submit(target);
  await start(consultation,short,'video/mp4',{status:denied});
  const previous=await state(other);
  const prefix='/api/service-orders/'+other.id;
  assert.ok(previous.videoUrl.startsWith(prefix+'/video?link='));
  const externalPath=previous.videoUrl.slice(prefix.length);
  assert.doesNotMatch(JSON.stringify(previous),/PRIVATE_CIRCLE_LINK|video\.example\.test/);
  for(const who of [owner,actor])assert.equal(await request(other,externalPath,{who,status:302}),link);
  for(const who of strangers)await request(other,externalPath,{who,status:denied});
  await request(other,externalPath,foreign);
  await request(order,'',{method:'PATCH',body:{action:'video',url:link,version:0},status:409});
  assert.equal(eventCount(order),0);
  assert.equal((await state(order)).videoUrl,null);
  await request(consultation,'',{method:'PATCH',body:{action:'video',url:link,version:0},status:denied});
  await start(order,short,'video/mp4',foreign);
  await start(order,short,'video/mp4',{body:{version:0,type:'video/mp4',size:short.length,circle:true,durationMs:100},status:400});
  for(const who of [owner,...strangers])await start(order,short,'video/mp4',{who,status:denied});

  // Handoff enables staging. Staged chunks remain private to the assigned reviewer.
  const abandoned=await upload(order,short);
  assert.ok(chunkCount(abandoned)>0);
  assert.equal((await state(order)).videoFileReady,false);
  assert.equal((await cards(order)).length,0);
  await denyReads(order,abandoned,owner);
  await denyReads(order,abandoned,actor);
  await cancel(order,abandoned,foreign);
  for(const who of [owner,...strangers]){
    await put(order,abandoned,short,0,{who,status:denied});
    await publish(order,abandoned,{who,status:denied});
    await cancel(order,abandoned,{who,status:denied});
  }
  await cancel(other,abandoned,{status:denied});
  await publish(other,abandoned,{status:denied});
  await cancel(order,abandoned);
  assert.equal(chunkCount(abandoned),0);
  await publish(order,abandoned,{status:denied});
  await put(order,abandoned,short,0,{status:denied});
  assert.equal(version(order),0);

  await take(order);
  // A legal trailing MP4 free box forces a second chunk even for a small synthetic clip.
  const free=Buffer.alloc(chunkSize+32);
  free.writeUInt32BE(free.length,0);
  free.write('free',4);
  free.write('PRIVATE_CIRCLE_METADATA',8);
  const padded=Buffer.concat([short,free]);
  const {uploadId:first}=await start(order,padded);
  const chunk=padded.subarray(0,chunkSize);
  await put(order,first,chunk.subarray(1),0,{status:invalid});
  await put(order,first,chunk);
  await put(order,first,chunk); // acknowledged chunk can be retried
  assert.equal(chunkCount(first),1);
  const conflict=Buffer.from(chunk);conflict[conflict.length-1]^=1;
  await put(order,first,conflict,0,{status:409});
  await publish(order,first,{status:409});
  await denyReads(order,first,owner);
  for(let offset=chunkSize;offset<padded.length;offset+=chunkSize)
    await put(order,first,padded.subarray(offset,offset+chunkSize),offset/chunkSize);
  await publish(order,first,foreign);
  db.prepare("DELETE FROM staff_roles WHERE account_id=? AND role='operator'").bind(actor).run();
  await publish(order,first,{status:denied});
  await request(other,externalPath,{who:actor,status:denied});
  grant();

  // A chat insertion failure must also roll back the file, the new order revision and the audit event.
  db.prepare(`CREATE TRIGGER reject_circle BEFORE INSERT ON order_messages WHEN NEW.kind='video'
    BEGIN SELECT RAISE(ABORT,'PRIVATE_CIRCLE_ABORT'); END`).run();
  try{await publish(order,first,{status:[500,503]});}
  finally{db.prepare('DROP TRIGGER reject_circle').run();}
  assert.equal(version(order),0);
  assert.equal(eventCount(order),0);
  assert.equal((await cards(order)).length,0);
  assert.equal((await state(order)).videoFileReady,false);
  await denyReads(order,first,owner);
  const published=await publish(order,first);
  assert.equal(published.version,1);
  assert.equal(published.videoFileReady,true);
  assert.equal(published.complete,false,'a recording alone cannot complete a review');
  assert.equal((await publish(order,first)).version,1,'lost publication response');
  assert.equal(eventCount(order),1);
  await clipCard(order,first);
  const firstHash=await verifyFile(order,first);
  await cancel(order,first,{status:denied});
  for(const who of strangers)await denyReads(order,first,who);
  await denyReads(other,first,owner);
  await denyReads(consultation,first,actor);
  await read(order,first,foreign);
  await read(order,first,{headers:{'sec-fetch-site':'cross-site'},status:403});
  db.prepare("DELETE FROM staff_roles WHERE account_id=? AND role='operator'").bind(actor).run();
  await denyReads(order,first,actor);
  grant();

  // Approval and a replacement both advance the shared order version. A stale upload cannot publish.
  const obsolete=await upload(order,short);
  const {preview}=await request(order,'/preview',{method:'POST',body:{revision:0}});
  await request(order,'/issue',{method:'POST',body:{token:preview.token,revision:0,requestId:randomUUID(),confirm:true}});
  const issued=await state(order);
  assert.ok(issued.complete&&issued.signatureReady&&issued.videoFileReady);
  assert.equal(issued.review.status,'issued');
  await publish(order,obsolete,{status:denied});
  await cancel(order,obsolete);
  assert.equal(chunkCount(obsolete),0,'discard a stale upload without affecting any published clip');
  const second=await upload(order,webm,'video/webm');
  await denyReads(order,second,owner);
  assert.equal(hash(Buffer.from(await (await read(order,first)).arrayBuffer())),firstHash);
  const again=await publish(order,second);
  assert.equal(again.version,issued.version+1);
  assert.equal(eventCount(order),2);
  assert.deepEqual((await cards(order)).map(item=>item.video.id),[first,second]);
  await clipCard(order,second);
  const secondHash=await verifyFile(order,second);
  assert.equal(hash(Buffer.from(await (await read(order,first)).arrayBuffer())),firstHash);
  await request(order,'/video?v='+published.version,{who:owner,status:404});
  const latest=await request(order,'/video?v='+again.version,{who:owner});
  assert.equal(hash(Buffer.from(await latest.arrayBuffer())),secondHash);
  await request(order,'',{method:'PATCH',body:{action:'video',url:link,version:again.version},status:409});
  assert.equal(version(order),again.version);
  assert.equal(eventCount(order),2);
  assert.equal(hash(Buffer.from(await (await read(order,second)).arrayBuffer())),secondHash);
  await denyReads(order,randomUUID(),owner); // never fall back to the current recording for an unknown clip
  await denyReads(other,second,owner);

  // A valid container signature alone does not prove that the file can be played.
  const broken=Buffer.alloc(64);
  broken.writeUInt32BE(24,0);broken.write('ftypisom',4);broken.write('isommp42',16);
  broken.writeUInt32BE(40,24);broken.write('mdat',28);broken.write('PRIVATE_CIRCLE_CORRUPT',32);
  for(const bad of [broken,silent,s91]){
    const id=await upload(other,bad);
    await publish(other,id,{status:invalid});
    assert.equal(version(other),0);
    assert.equal((await state(other)).videoUrl,previous.videoUrl,'an invalid file must not retire an existing link');
    assert.equal((await cards(other)).length,0);
    await denyReads(other,id,owner);
    assert.doesNotMatch(app.logs(),/PRIVATE_CIRCLE_|moov atom not found|ffmpeg version/i);
  }
  for(const [seconds,source] of [[89,s89],[90,s90]]){
    const id=await upload(other,source);
    if(seconds===89)assert.equal(await request(other,externalPath,{who:owner,status:302}),link);
    const result=await publish(other,id);
    assert.ok(result.videoFileReady&&!result.videoUrl);
    await request(other,externalPath,{who:owner,status:404});
    await clipCard(other,id,seconds);
    await verifyFile(other,id);
    await denyReads(order,id,owner);
  }

  // A paid guest must be able to play the video before the first email login.
  const key=randomBytes(32).toString('hex'),guest='guest:'+hash(key);
  cookies.set(guest,'__Host-criterion_guest='+key);
  const guestOrder=purchase({user:guest,link});
  await submit(guestOrder);
  const guestDoc=await app.dispatchFetch(origin+'/api/documents/'+guestOrder.documentId,{
    headers:{origin,cookie:cookies.get(guest)},redirect:'manual',
  });
  assert.equal(guestDoc.status,200);
  const guestPath=(await guestDoc.json()).order.videoUrl;
  assert.ok(guestPath.startsWith('/api/service-orders/'+guestOrder.id+'/video?link='));
  const path=guestPath.slice(('/api/service-orders/'+guestOrder.id).length);
  assert.equal(await request(guestOrder,path,{who:guest,status:302}),link);
  await request(guestOrder,path,{who:'other',status:denied});
  const phone=await upload(guestOrder,mov,'video/quicktime');
  await publish(guestOrder,phone);
  await request(guestOrder,path,{who:guest,status:404});
  await clipCard(guestOrder,phone);
  await verifyFile(guestOrder,phone);
  await denyReads(guestOrder,phone,'other');
  await denyReads(order,first,guest);

  const pending=await upload(order,short);
  db.prepare("UPDATE payment_orders SET status='REFUNDED' WHERE id=?").bind(order.id).run();
  db.prepare("UPDATE documents SET billing_state='refunded' WHERE id=?").bind(order.documentId).run();
  await publish(order,pending,{status:denied});
  await start(order,short,'video/mp4',{status:denied});
  for(const who of [actor,owner]){
    const chat=await messages(order,who);
    assert.equal(chat.status,'refunded');
    assert.equal(chat.items.filter(item=>item.kind==='video').length,2,'history survives a refund');
    assert.ok(!chat.items.some(item=>item.video));
    for(const id of [first,second])await denyReads(order,id,who);
    await request(order,'/video?v='+again.version,{who,status:denied});
  }
  assert.equal(eventCount(order),2);
  assert.deepEqual(outbound,[]);
  assert.doesNotMatch(app.logs(),/PRIVATE_CIRCLE_|@example\.test|moov atom not found|ffmpeg version/i);
  console.log('Video circles passed:',checks,'HTTP checks for 89/90/91 seconds, decoding, sound, cancel, retries, atomic chat, history, guests, private ranges and refunds.');
}finally{
  await app.dispose();
}
