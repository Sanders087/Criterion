import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {buffer as collect} from 'node:stream/consumers';
import {isAbsolute,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)||moduleName.startsWith('.')?pathToFileURL(resolve(moduleName)).href:moduleName);
const owner='client',reviewer='andrey',errors=[],unexpected=[];
const fixture=fileURLToPath(new URL('./fixtures/circle.mp4',import.meta.url));
const app=await createTestApp({localOrigin:true,
  bindings:{CRITERION_REVIEWER_ID:reviewer,CRITERION_ORDER_OPERATORS:reviewer},
  fetchMock:{async dispatch({url}){unexpected.push(new URL(url).origin);throw new Error('No external providers');}},
});
const db=app.database(),origin=app.origin;
let browser;

function purchase(packageId){
  const pack=packageById(packageId);
  const doc=makeContract('sale','form',packageId==='video'?'Видео о поставке':'Консультация о поставке');
  doc.stage='review';
  doc.revision=1;
  doc.sections=[{id:'term',title:'Срок поставки',content:'Поставка в течение пяти рабочих дней.'}];
  doc.versions.push(snapshot(doc,'Черновик'));
  const paid=Date.now()-60000,id=randomUUID();
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'paid',?)`).bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,packageId).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?)`).bind(id,doc.id,owner,doc.id,pack.amount,paid,paid,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Тестовый заказ']})).run();
  db.prepare(`INSERT INTO order_reviews(order_id,reviewer_id,state,paid_at,due_at,submitted_at,version_number,snapshot)
    VALUES(?,?,'working',?,?,?,1,?)`).bind(id,reviewer,paid,paid+172800000,paid+1,
      JSON.stringify({number:1,at:doc.createdAt,title:doc.title,sections:doc.sections})).run();
  return {id,doc,endpoint:'/api/service-orders/'+id+'/video'};
}

// Keep Chromium's native MediaRecorder, codecs and permission checks. Inputs are
// synthetic devices only and all application traffic is constrained to loopback.
async function session(actor,width){
  const token=randomBytes(32).toString('hex'),now=Date.now();
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(actor,actor+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),actor,now+600000).run();
  const context=await browser.newContext({viewport:{width,height:844},hasTouch:true,isMobile:true,
    serviceWorkers:'block',reducedMotion:'reduce'});
  context.setDefaultTimeout(18000);
  await context.addCookies([{name:'__Host-criterion_session',value:token,url:origin.replace('http:','https:'),httpOnly:true,secure:true}]);
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin===origin)return route.continue();
    unexpected.push(url.origin);
    return route.abort();
  });
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
    const capture=window.__capture={streams:[],calls:[],deny:false,urls:new Map()};
    const open=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async options=>{
      capture.calls.push({audio:Boolean(options?.audio),video:Boolean(options?.video)});
      if(capture.deny)throw new DOMException('Permission denied','NotAllowedError');
      const stream=await open(options);
      capture.streams.push(stream);
      return stream;
    };
    const create=URL.createObjectURL.bind(URL),revoke=URL.revokeObjectURL.bind(URL);
    URL.createObjectURL=value=>{
      const url=create(value);
      if(value.type?.startsWith('video/'))capture.urls.set(url,value);
      return url;
    };
    URL.revokeObjectURL=url=>{capture.urls.delete(url);return revoke(url);};
  });
  return page;
}

const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const chat=page=>page.getByRole('region',{name:'Чат заказа',exact:true});
const dialog=page=>page.getByRole('dialog',{name:'Видеокружок',exact:true});
const countRequests=page=>page.evaluate(()=>window.__capture.calls.length);
const published=id=>db.prepare("SELECT count(*) AS n FROM order_service_events WHERE order_id=? AND action='video'").bind(id).first().n;
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

async function fits(page){
  const result=await page.evaluate(()=>[innerWidth,document.documentElement.scrollWidth]);
  assert.ok(result[1]<=result[0]+1,'Horizontal overflow at '+result[0]+' px');
}
async function closed(page){
  await dialog(page).waitFor({state:'hidden'});
  await page.waitForFunction(()=>window.__capture.urls.size===0 &&
    window.__capture.streams.every(s=>s.getTracks().every(t=>t.readyState==='ended')));
}
async function openTask(page,id){
  await page.goto(origin+'/admin?tab=tasks&task='+id);
  await chat(page).getByRole('textbox',{name:'Сообщение',exact:true}).waitFor();
}
async function assertNoVideoControls(page){
  assert.equal(await button(chat(page),'Записать видео').count(),0);
  assert.equal(await button(chat(page),'Загрузить с телефона').count(),0);
  assert.equal(await countRequests(page),0);
}
async function start(page){
  await button(chat(page),'Записать видео').click();
  await live(page);
}
async function live(page){
  const panel=dialog(page);
  await button(panel,'Остановить запись').waitFor();
  await panel.getByRole('timer').waitFor();
  await page.waitForFunction(()=>{
    const camera=document.querySelector('video[aria-label="Камера"]');
    const stream=window.__capture.streams.at(-1);
    return camera?.videoWidth>0 && ['video','audio'].every(kind=>stream?.getTracks().some(t=>t.kind===kind&&t.readyState==='live'));
  });
}
async function preview(page){
  const panel=dialog(page),video=panel.locator('video[aria-label="Предпросмотр видео"]');
  await video.waitFor();
  await page.waitForFunction(()=>window.__capture.streams.every(s=>s.getTracks().every(t=>t.readyState==='ended')));
  await video.evaluate(async node=>{node.muted=false;await node.play();});
  await page.waitForFunction(()=>{
    const node=document.querySelector('video[aria-label="Предпросмотр видео"]');
    return node?.videoWidth>0&&node.currentTime>0&&!node.muted;
  });
  return video.evaluate(async node=>{
    node.pause();
    const file=window.__capture.urls.get(node.currentSrc||node.src);
    if(!file?.size)throw new Error('Preview has no local recording');
    const hash=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
    return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
  });
}

async function permissionAndCleanup(page){
  const panel=dialog(page);
  await page.evaluate(()=>{window.__capture.deny=true;});
  await button(chat(page),'Записать видео').click();
  await panel.getByRole('alert').first().waitFor();
  assert.match(await panel.innerText(),/микрофон|камер/i);
  await button(panel,'Отменить').click();
  await closed(page);
  await page.evaluate(()=>{window.__capture.deny=false;});
  await start(page);
  await button(panel,'Отменить').click();
  await closed(page);
  await start(page);
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await closed(page);
}
async function recording(page){
  const panel=dialog(page);
  await start(page);
  await page.waitForFunction(()=>document.querySelector('video[aria-label="Камера"]')?.currentTime>=1.15);
  assert.match(await panel.getByRole('timer').innerText(),/00:0[1-9]/);
  await fits(page);
  // Jump the page timer, without waiting 90 real seconds. HTTP tests use real
  // recordings on both sides of the server duration limit.
  await page.clock.fastForward(90000);
  const first=await preview(page);
  await button(panel,'Переснять').click();
  await live(page);
  await page.waitForFunction(()=>document.querySelector('video[aria-label="Камера"]')?.currentTime>=2.1);
  await button(panel,'Остановить запись').click();
  const second=await preview(page);
  assert.notEqual(first,second);
  assert.ok(await page.evaluate(()=>window.__capture.calls.every(c=>c.video&&c.audio)));
  return second;
}
async function choose(page){
  const before=await countRequests(page);
  const [picker]=await Promise.all([page.waitForEvent('filechooser'),button(chat(page),'Загрузить с телефона').click()]);
  await picker.setFiles(fixture);
  const file=await preview(page);
  assert.equal(await countRequests(page),before,'File selection must not request the camera or microphone');
  return file;
}

async function publication(operator,client,order,expected,count){
  const panel=dialog(operator),endpoint=origin+order.endpoint,failed=[];
  let uploadId,bodyHash,starts=0;
  const intercept=async route=>{
    const req=route.request(),method=req.method();
    if(method==='POST')starts++;
    if(method==='PUT'&&failed.length<2){
      // Drop the reply only after SQLite has accepted the first numbered part.
      const saved=await route.fetch({maxRedirects:0});
      try{
        if(!saved.ok())return await route.fulfill({response:saved});
        failed.push([req.headers()['x-upload-id'],req.headers()['x-chunk-index']]);
        return await route.abort('connectionreset');
      }finally{await saved.dispose();}
    }
    if(method==='PATCH'){
      uploadId=req.postDataJSON().uploadId;
      const parts=db.prepare('SELECT bytes FROM order_video_chunks WHERE upload_id=? ORDER BY chunk_index')
        .bind(uploadId).all().results;
      bodyHash=digest(Buffer.concat(parts.map(row=>row.bytes)));
    }
    return route.continue();
  };
  await operator.route(endpoint,intercept);
  try{
    await button(panel,'Отправить видео').click();
    const retry=button(panel,'Повторить отправку');
    await retry.waitFor();
    assert.equal(failed.length,2);
    assert.deepEqual(failed[0],failed[1]);
    assert.equal(failed[0][1],'0');
    assert.equal(published(order.id),count-1);
    const status=await client.evaluate(async url=>(await fetch(url,{headers:{Range:'bytes=0-8'}})).status,
      endpoint+'?clip='+failed[0][0]);
    assert.equal(status,404,'An unfinished upload must remain private');
    const [response]=await Promise.all([
      operator.waitForResponse(r=>r.url()===endpoint&&r.request().method()==='PATCH',{timeout:60000}),
      retry.click(),
    ]);
    assert.equal(response.status(),200,'The server must accept the previewed clip');
    assert.equal(starts,1);
    assert.equal(uploadId,failed[0][0]);
    assert.equal(bodyHash,expected,'The exact file just previewed should be sent');
    await closed(operator);
    assert.equal(published(order.id),count);
    return uploadId;
  }finally{await operator.unroute(endpoint,intercept);}
}

async function cancelUpload(page,order){
  await choose(page);
  const endpoint=origin+order.endpoint,panel=dialog(page);
  let unblock;
  const blocked=new Promise(resolve=>{unblock=resolve;});
  let waiting,failed;
  const uploaded=new Promise((resolve,reject)=>{waiting=resolve;failed=reject;});
  const intercept=async route=>{
    if(route.request().method()!=='PUT')return route.continue();
    let response;
    try{
      response=await route.fetch({maxRedirects:0,timeout:12000});
      waiting({id:route.request().headers()['x-upload-id'],ok:response.ok()});
      await blocked;
      await route.fulfill({response}).catch(()=>{});
    }catch(error){failed(error);await route.abort().catch(()=>{});}
    finally{await response?.dispose();}
  };
  await page.route(endpoint,intercept);
  try{
    const [req]=await Promise.all([
      page.waitForRequest(r=>r.url()===endpoint&&r.method()==='PUT'),
      button(panel,'Отправить видео').click(),
    ]);
    const result=await uploaded;
    assert.equal(result.ok,true);
    assert.equal(result.id,req.headers()['x-upload-id']);
    await panel.getByRole('progressbar',{name:'Загрузка видео'}).waitFor();
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url()===endpoint&&r.request().method()==='DELETE'),
      button(panel,'Отменить').click(),
    ]);
    assert.ok(response.ok());
    assert.equal(db.prepare('SELECT count(*) AS n FROM order_video_chunks WHERE upload_id=?').bind(result.id).first().n,0);
    await closed(page);
    assert.equal(published(order.id),0);
  }finally{unblock();await page.unroute(endpoint,intercept);}
}

async function receive(client,order,clip){
  const item=chat(client).locator('li[data-clip="'+clip+'"]');
  await item.waitFor();
  await item.scrollIntoViewIfNeeded();
  const player=item.locator('video[aria-label="Видеоразбор"]');
  const startURL=client.url();
  await button(item,'Воспроизвести').click();
  await client.waitForFunction(id=>{
    const media=document.querySelector('li[data-clip="'+id+'"] video');
    return media?.videoWidth>0&&media.currentTime>0&&!media.muted&&media.volume>0;
  },clip);
  await button(item,'Пауза').click();
  const playback=await player.evaluate(node=>({
    source:node.currentSrc||node.src,paused:node.paused,duration:node.duration,
    audio:node.webkitAudioDecodedByteCount>0||node.captureStream().getAudioTracks().length>0,
  }));
  assert.ok(playback.paused&&playback.audio,'A video with a decodable audio track must play and pause');
  assert.ok(playback.duration>0&&playback.duration<=90);
  assert.equal(new URL(playback.source).origin,origin);
  assert.equal(new URL(playback.source).pathname,order.endpoint);
  assert.equal(new URL(playback.source).searchParams.get('clip'),clip);
  await button(item,'Выключить звук').click();
  assert.ok(await player.evaluate(node=>node.muted));
  await button(item,'Включить звук').click();
  assert.equal(await player.evaluate(node=>node.muted),false);
  assert.match(await item.innerText(),/\d:\d\d/);
  const times=await item.locator('time[datetime]').evaluateAll(nodes=>nodes.map(node=>Date.parse(node.dateTime)));
  assert.ok(times.some(ms=>Math.abs(ms-Date.now()-90*86400000)<=86400000),'Show the planned expiry date');
  const [file]=await Promise.all([
    client.waitForEvent('download'),
    item.getByRole('link',{name:'Скачать видео',exact:true}).click(),
  ]);
  try{
    const bytes=await collect(await file.createReadStream());
    const comparison=await client.evaluate(async id=>{
      const response=await fetch(id);
      const hash=await crypto.subtle.digest('SHA-256',await response.arrayBuffer());
      return {status:response.status,cache:response.headers.get('cache-control'),
        digest:Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')};
    },order.endpoint+'?clip='+clip);
    assert.equal(comparison.status,200);
    assert.match(comparison.cache,/no-store/);
    assert.equal(bytes.toString('latin1',4,8),'ftyp');
    assert.equal(digest(bytes),comparison.digest);
  }finally{await file.delete();}
  await fits(client);
  assert.equal(client.url(),startURL);
  // Edge exposes its built-in download hub as a Playwright page.
  const tabs=client.context().pages().filter(page=>page.url()!=='edge://downloads-hub/');
  assert.ok(tabs.length===1&&tabs[0]===client,'Downloading a video must not open another tab');
}

try{
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined,
    args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio']});
  const video=purchase('video'),consultation=purchase('consultation');
  const [client,operator]=await Promise.all([session(owner,412),session(reviewer,390)]);
  await operator.clock.install();
  await client.clock.install();
  await Promise.all([client.goto(origin+'/documents'),openTask(operator,consultation.id)]);
  await assertNoVideoControls(operator);
  await button(client,'Разберусь самостоятельно').click();
  await client.getByRole('link',{name:video.doc.title,exact:true}).click();
  await chat(client).getByRole('textbox',{name:'Сообщение',exact:true}).waitFor();
  await assertNoVideoControls(client);
  await openTask(operator,video.id);
  await operator.bringToFront();
  assert.equal(await countRequests(operator),0);
  await permissionAndCleanup(operator);
  await cancelUpload(operator,video);
  const second=await recording(operator);
  assert.equal(published(video.id),0);
  const recorded=await publication(operator,client,video,second,1);
  // Exercise an upload from the other mobile layout with no extra permissions.
  await operator.setViewportSize({width:412,height:844});
  await client.setViewportSize({width:390,height:844});
  const selected=await choose(operator);
  const uploaded=await publication(operator,client,video,selected,2);
  assert.notEqual(recorded,uploaded);
  await fits(operator);
  await client.bringToFront();
  // Existing chat receives both publications by polling without a manual refresh.
  await receive(client,video,recorded);
  await receive(client,video,uploaded);
  const summary=client.getByRole('region',{name:'Ваш заказ',exact:true});
  const jump=button(summary,'Перейти к видео');
  const latestPlayer=chat(client).locator('li[data-clip="'+uploaded+'"] .circle-toggle');
  await jump.waitFor();
  assert.equal(await summary.locator('video,a[href*="/video"]').count(),0);
  assert.equal(await summary.getByText('Ожидает подготовки видео',{exact:true}).count(),0);
  assert.equal(await chat(client).locator('li[data-clip]').count(),2);
  await jump.click();
  await client.waitForFunction(id=>document.activeElement?.closest('[data-clip]')?.dataset.clip===id,uploaded);
  // A new conversation starts at the latest page. The jump must also find an older clip.
  const append=db.prepare("INSERT INTO order_messages(order_id,seq,author,kind,text,created_at) VALUES(?,?,'reviewer','text',?,?)");
  const last=db.prepare('SELECT max(seq) n FROM order_messages WHERE order_id=?').bind(video.id).first().n;
  for(let i=1;i<=63;i++)append.bind(video.id,last+i,'Комментарий '+i,Date.now()).run();
  await client.reload();
  await chat(client).getByText('Комментарий 63',{exact:true}).waitFor();
  assert.equal(await latestPlayer.count(),0);
  await jump.click();
  await client.waitForFunction(id=>document.activeElement?.closest('[data-clip]')?.dataset.clip===id,uploaded);
  assert.ok(await latestPlayer.evaluate(el=>{
    const rect=el.getBoundingClientRect(), feed=el.closest('.order-chat-feed').getBoundingClientRect();
    return rect.top>=Math.max(feed.top,0)&&rect.bottom<=Math.min(feed.bottom,window.innerHeight);
  }));
  assert.equal(await chat(client).locator('li[data-clip]').count(),2);
  await assertNoVideoControls(client);
  const download=chat(client).locator('li[data-clip="'+uploaded+'"] a.circle-save');
  await download.waitFor();
  assert.equal(new URL(await download.getAttribute('href'),origin).searchParams.get('download'),'1');
  await summary.locator('time.video-expires[datetime]').waitFor();
  await fits(client);
  // 90 days exceeds one browser timer. Cross the boundary in the same tab.
  // Keep each Playwright jump below the signed 32-bit timer limit.
  for(const days of [23,23,23,20])await client.clock.fastForward(days*86_400_000);
  assert.equal(await download.count(),1);
  assert.equal(await chat(client).locator('li[data-clip]').count(),2);
  await client.clock.fastForward(2*86_400_000);
  await summary.locator('[data-video-expired="true"]').first().waitFor();
  await chat(client).locator('li[data-video-expired="true"]').nth(1).waitFor();
  assert.equal(await summary.locator('video').count(),0);
  assert.equal(await download.count(),0);
  assert.equal(await jump.count(),0);
  assert.equal(await chat(client).locator('li[data-clip],a.circle-save').count(),0);
  await fits(client);
  assert.deepEqual(errors,[]);
  assert.deepEqual(unexpected,[]);
  console.log('Video messages passed: private mobile capture, permission denial, clock limit, retake, cleanup, file selection, upload interruption, retry, protected playback and downloads.');
}finally{
  try{await browser?.close();}finally{await app.dispose();}
}
