import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';
import {calendarFake,bindingsGoogle} from './google-fixture.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)||moduleName.startsWith('.')?pathToFileURL(resolve(moduleName)).href:moduleName);
const owner='customer',reviewer='reviewer',errors=[],external=[];
const google=calendarFake();
const app=await createTestApp({localOrigin:true,fetchMock:google,
  bindings:{...bindingsGoogle,CRITERION_REVIEWER_ID:reviewer,CRITERION_ORDER_OPERATORS:reviewer},
});
const db=app.database(),origin=app.origin;
let browser;

function consultation(){
  const pack=packageById('consultation');
  const doc=makeContract('services','form','Согласование условий консультации');
  doc.stage='review';
  doc.revision=1;
  doc.sections=[{id:'term',title:'Предмет',content:'Тестовый договор для проверки записи.'}];
  doc.versions.push(snapshot(doc,'Проверка'));
  const paid=Date.now()-60000,id=randomUUID();
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,1,?,?,'paid',?)`).bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),
      doc.createdAt,doc.updatedAt,pack.id).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?)`).bind(id,doc.id,owner,doc.id,pack.amount,paid,paid,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Тестовый заказ']})).run();
  db.prepare(`INSERT INTO order_reviews(order_id,reviewer_id,state,paid_at,due_at,submitted_at,version_number,snapshot)
    VALUES(?,?,'working',?,?,?,1,?)`).bind(id,reviewer,paid,paid+172800000,paid+1,
      JSON.stringify({number:1,at:doc.createdAt,title:doc.title,sections:doc.sections})).run();
  return {id,title:doc.title,path:'/api/service-orders/'+id+'/booking'};
}
async function session(actor,width,timezoneId){
  const token=randomBytes(32).toString('hex'),now=Date.now();
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(actor,actor+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),actor,now+600000).run();
  const context=await browser.newContext({viewport:{width,height:844},hasTouch:true,isMobile:true,timezoneId,
    locale:'ru-RU',serviceWorkers:'block',reducedMotion:'reduce'});
  context.setDefaultTimeout(18000);
  await context.addCookies([{name:'__Host-criterion_session',value:token,url:origin.replace('http:','https:'),httpOnly:true,secure:true}]);
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin===origin)return route.continue();
    external.push(url.origin);
    return route.abort();
  });
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  return page;
}

const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const join=scope=>scope.getByRole('link',{name:'Войти в Google Meet',exact:true});
async function fits(panel){
  const widths=await panel.evaluate(node=>[innerWidth,document.documentElement.scrollWidth,node.clientWidth,node.scrollWidth]);
  assert.ok(widths[1]<=widths[0]+1&&widths[3]<=widths[2]+1,'Horizontal overflow at '+widths[0]+' px: '+widths);
}
async function submit(page,path,control,method='POST'){
  const [response]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===path&&r.request().method()===method),
    control.click(),
  ]);
  assert.ok(response.ok(),method+' '+path+' returned '+response.status());
  return response.json();
}

try{
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
  const order=consultation();
  const [client,andrey]=await Promise.all([session(owner,390,'Europe/Moscow'),session(reviewer,360,'Asia/Bangkok')]);
  const date=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
  const local=date+'T18:00',iso=new Date(local+':00+07:00').toISOString();
  const at='[data-slot-at="'+iso+'"]';
  await andrey.goto(origin+'/admin?tab=tasks');
  const schedule=andrey.locator('details.consultation-schedule');
  await schedule.locator('summary').click();
  await schedule.getByLabel('Начало по Бангкоку',{exact:true}).fill(local);
  const opened=await submit(andrey,'/api/admin/schedule',button(schedule,'Опубликовать время'));
  assert.equal(opened.google.unavailable,false);
  await schedule.locator(at+'[data-state="free"]').waitFor();
  assert.doesNotMatch(await schedule.innerText(),/Учебный календарь/);
  await fits(schedule);

  await client.bringToFront();
  await client.goto(origin+'/documents');
  await button(client,'Разберусь самостоятельно').click();
  await client.getByRole('link',{name:order.title,exact:true}).click();
  const booking=client.getByRole('region',{name:'Запись на консультацию',exact:true});
  const slot=booking.locator('button'+at);
  const refresh=button(booking,'Обновить расписание');
  const confirm=button(booking,'Подтвердить запись');
  await slot.click();
  await confirm.waitFor();
  assert.match(await slot.innerText(),/14:00/);
  assert.doesNotMatch(await booking.innerText(),/Учебный календарь/);
  google.offline=true;
  await refresh.click();
  await booking.locator('[data-unavailable="true"]').waitFor();
  assert.equal(await slot.count(),0);
  assert.equal(await confirm.count(),0);
  google.offline=false;
  await refresh.click();
  await slot.click();

  google.pending=true;
  const booked=await submit(client,order.path,confirm);
  assert.equal(booked.google.sync,'synced');
  assert.equal(booked.google.meet,'pending');
  await booking.locator('[data-meet="pending"]').waitFor();
  assert.equal(await join(client).count(),0);
  assert.equal(await button(booking,'Проверить в Google').count(),0);
  await fits(booking);

  await andrey.bringToFront();
  await andrey.goto(origin+'/admin?tab=tasks&task='+order.id);
  const panel=andrey.locator('.calendar-reviewer');
  const check=button(panel,'Проверить в Google');
  await panel.locator('[data-meet="pending"]').waitFor();
  google.pending=false;
  const checked=await submit(andrey,order.path,check,'PATCH');
  assert.equal(checked.google.meet,'ready');
  await join(panel).waitFor();
  const href=await join(panel).getAttribute('href');
  assert.match(href,/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  await fits(panel);

  await client.bringToFront();
  await refresh.click();
  await join(booking).waitFor();
  assert.equal(await join(booking).getAttribute('href'),href);
  assert.equal(await join(booking).getAttribute('referrerpolicy'),'no-referrer');
  assert.match(await join(booking).getAttribute('rel'),/noreferrer/);
  await fits(booking);

  // A FreeBusy outage hides new slots without locking either participant out
  // of an already verified meeting.
  google.offline=true;
  await refresh.click();
  await booking.locator('[data-unavailable="true"]').waitFor();
  assert.equal(await join(booking).getAttribute('href'),href);
  google.offline=false;

  // An external edit must remove both copies of the old link and withhold the
  // previous confirmation until the reviewer checks the corrected event.
  await andrey.bringToFront();
  google.conflict=true;
  const conflict=await submit(andrey,order.path,check,'PATCH');
  assert.equal(conflict.google.sync,'conflict');
  await panel.locator('[data-sync="conflict"]').waitFor();
  assert.equal(await join(andrey).count(),0);
  assert.equal(await button(panel,'Перенести встречу').count(),0);
  await fits(panel);

  await client.bringToFront();
  await refresh.click();
  await booking.locator('.calendar-confirmed[data-sync="conflict"]').waitFor();
  assert.doesNotMatch(await booking.innerText(),/Вы записаны на консультацию/);
  assert.equal(await join(client).count(),0);
  assert.equal(await button(booking,'Отменить встречу').count(),0);
  await fits(booking);

  await andrey.bringToFront();
  google.conflict=false;
  const restored=await submit(andrey,order.path,check,'PATCH');
  assert.equal(restored.google.sync,'synced');
  await join(panel).waitFor();
  await client.bringToFront();
  await refresh.click();
  await join(booking).waitFor();

  await button(booking,'Отменить встречу').click();
  const cancelled=await submit(client,order.path,button(booking,'Подтвердить отмену'),'PATCH');
  assert.equal(cancelled.order.consultationStatus,'cancelled');
  await slot.click();
  await booking.getByLabel('Способ связи',{exact:true}).selectOption('telegram');
  const other=await submit(client,order.path,confirm);
  assert.equal(other.booking.method,'telegram');
  assert.equal(other.google.meet,'none');
  await booking.getByText('Telegram',{exact:true}).waitFor();
  assert.doesNotMatch(await booking.innerText(),/Meet/);
  assert.equal(await join(client).count(),0);
  assert.equal(await client.locator('a[href^="https://meet.google.com/"]').count(),0);
  assert.deepEqual(errors,[]);
  assert.deepEqual(external,[]);
  assert.doesNotMatch(app.logs(),/meet\.google\.com/);
  console.log('Google calendar browser passed: stale slots hidden, pending to ready Meet, private mobile access and rebooking on another channel.');
}finally{
  try{await browser?.close();}finally{await app.dispose();}
}
