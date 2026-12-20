import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)||moduleName.startsWith('.')?pathToFileURL(resolve(moduleName)).href:moduleName);
const owner='client',reviewer='andrey',errors=[],unexpected=[];
const app=await createTestApp({localOrigin:true,
  bindings:{CRITERION_REVIEWER_ID:reviewer,CRITERION_ORDER_OPERATORS:reviewer,CRITERION_CALENDAR_MODE:'mock'},
  fetchMock:{async dispatch({url}){unexpected.push(new URL(url).origin);throw new Error('No external providers');}},
});
const db=app.database(),origin=app.origin;
let browser;

function purchase(){
  const pack=packageById('consultation');
  const doc=makeContract('sale','form','Консультация по поставке');
  doc.stage='review';
  doc.revision=1;
  doc.sections=[{id:'term',title:'Срок поставки',content:'Поставка в течение пяти рабочих дней.'}];
  doc.versions.push(snapshot(doc,'Черновик'));
  const paid=Date.now()-60000,id=randomUUID();
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'paid',?)`).bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,pack.id).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?)`).bind(id,doc.id,owner,doc.id,pack.amount,paid,paid,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Тестовый заказ']})).run();
  db.prepare(`INSERT INTO order_reviews(order_id,reviewer_id,state,paid_at,due_at,submitted_at,version_number,snapshot)
    VALUES(?,?,'working',?,?,?,1,?)`).bind(id,reviewer,paid,paid+172800000,paid+1,
      JSON.stringify({number:1,at:doc.createdAt,title:doc.title,sections:doc.sections})).run();
  return {id,title:doc.title};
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
    unexpected.push(url.origin);
    return route.abort();
  });
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  await page.clock.install();
  return page;
}

const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
async function fits(page,panel){
  const widths=await panel.evaluate(node=>[innerWidth,document.documentElement.scrollWidth,node.clientWidth,node.scrollWidth]);
  assert.ok(widths[1]<=widths[0]+1&&widths[3]<=widths[2]+1,'Horizontal overflow at '+widths[0]+' px: '+widths);
}
async function submit(page,path,control,action){
  const method=action?'PATCH':'POST';
  const [response]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===path&&r.request().method()===method),
    control.click(),
  ]);
  if(action)assert.equal(response.request().postDataJSON().action,action);
  assert.ok(response.ok(),method+' '+path+' returned '+response.status());
  return response.json();
}
async function checkEvent(chat,id,kind,count=1){
  const events=db.prepare("SELECT seq,text FROM order_messages WHERE order_id=? AND author='system' AND kind=? ORDER BY seq")
    .bind(id,kind).all().results;
  assert.equal(events.length,count,kind+' event count');
  // The same type of message can already be visible after a previous change.
  const event=events.at(-1);
  const item=chat.getByRole('group',{name:'История сообщений'}).locator('li[data-seq="'+event.seq+'"]');
  await item.waitFor();
  assert.ok((await item.textContent()).includes(event.text));
  if(kind==='rescheduled')assert.match(event.text,count===1
    ? /Консультация перенесена.*14:00.*16:00.*Europe\/Moscow/
    : /Консультация перенесена.*16:00.*18:00.*Europe\/Moscow/);
  if(kind==='cancelled')assert.match(event.text,/Консультация отменена.*18:00.*Europe\/Moscow/);
}
const slotAt=iso=>'[data-slot-at="'+iso+'"]';
const confirmedAt=(panel,iso)=>panel.locator('.calendar-confirmed time[datetime="'+iso+'"]');
function scheduled(result,iso,method='meet'){
  assert.equal(result.booking.status,'scheduled');
  assert.equal(result.booking.start,Date.parse(iso));
  assert.equal(result.booking.zone,'Europe/Moscow');
  assert.equal(result.booking.method,method);
  assert.equal(result.order.consultationStatus,'scheduled');
  assert.equal(Date.parse(result.order.consultationAt),result.booking.start);
  assert.equal(result.order.meetingUrl,null);
}

try{
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
  const order=purchase();
  const path='/api/service-orders/'+order.id+'/booking';
  const [client,andrey]=await Promise.all([session(owner,390,'Europe/Moscow'),session(reviewer,360,'Asia/Bangkok')]);
  await Promise.all([client.goto(origin+'/documents'),andrey.goto(origin+'/admin?tab=tasks')]);
  await button(client,'Разберусь самостоятельно').click();
  await client.getByRole('link',{name:order.title,exact:true}).click();
  const chat=client.getByRole('region',{name:'Чат заказа',exact:true});
  const booking=chat.getByRole('region',{name:'Запись на консультацию',exact:true});
  await booking.getByText('Пока нет свободного времени.').waitFor();
  const schedule=andrey.locator('details.consultation-schedule');
  await andrey.bringToFront();
  await schedule.locator('summary').filter({hasText:'Время консультаций'}).click();
  const day=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
  async function publish(hour){
    await schedule.getByLabel('Начало по Бангкоку',{exact:true}).fill(day+'T'+hour+':00');
    const data=await submit(andrey,'/api/admin/schedule',button(schedule,'Опубликовать время'));
    const iso=new Date(day+'T'+hour+':00:00+07:00').toISOString();
    await schedule.locator(slotAt(iso)+'[data-state="free"]').waitFor();
    return {iso,slots:data.slots};
  }
  const published=await publish(18);
  const iso=published.iso;
  assert.equal(published.slots.length,1);
  assert.equal(published.slots[0].start,Date.parse(day+'T11:00:00.000Z'));
  const at=slotAt(iso);
  assert.match(await schedule.locator(at).innerText(),/18:00.*19:00/);
  const clientTime=(await publish(20)).iso;
  const reviewerTime=(await publish(22)).iso;
  await fits(andrey,schedule);

  // Both panels were already open. Advance the polling interval without clicking refresh.
  await client.bringToFront();
  await client.clock.fastForward(31000);
  const slot=booking.locator('button'+at);
  await slot.waitFor();
  assert.match(await slot.innerText(),/14:00/);
  assert.match(await booking.innerText(),/Europe\/Moscow/);
  await slot.click();
  const method=booking.getByLabel('Способ связи',{exact:true});
  assert.equal(await method.inputValue(),'meet');
  assert.deepEqual(await method.locator('option').allTextContents(),['Google Meet','Microsoft Teams','Яндекс Телемост','WhatsApp','Telegram']);
  await fits(client,booking);
  scheduled(await submit(client,path,button(booking,'Подтвердить запись')),iso);
  const confirmed=confirmedAt(booking,iso);
  await confirmed.first().waitFor();
  assert.equal(await confirmed.count(),2);
  assert.match(await confirmed.first().innerText(),/14:00.*15:00/);
  assert.match(await confirmed.last().innerText(),/18:00.*19:00/);
  assert.match(await booking.innerText(),/Вы записаны на консультацию/);
  assert.equal(await slot.count(),0);
  await fits(client,booking);
  const summary=client.getByRole('region',{name:'Ваш заказ',exact:true});
  await summary.getByText('Вы записаны на консультацию',{exact:true}).waitFor();
  await checkEvent(chat,order.id,'booked');

  await andrey.bringToFront();
  await andrey.clock.fastForward(31000);
  await schedule.locator(at+'[data-state="booked"]').waitFor();
  assert.equal(await schedule.locator(at).getByRole('button',{name:/Снять с публикации/}).count(),0);
  await fits(andrey,schedule);
  await client.bringToFront();
  await client.reload();
  await confirmed.first().waitFor();
  assert.equal(await button(booking,'Подтвердить запись').count(),0);

  // A client moves the appointment to 16:00 Moscow. Leaving the picker first
  // must not change the appointment or emit a notification.
  const move=button(booking,'Перенести встречу');
  const choice=booking.locator('button'+slotAt(clientTime));
  await move.click();
  await choice.click();
  await button(booking,'Оставить как есть').click();
  await confirmed.first().waitFor();
  assert.equal(await button(booking,'Подтвердить перенос').count(),0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_messages WHERE order_id=? AND kind='rescheduled'").bind(order.id).first().n,0);
  await move.click();
  assert.match(await choice.innerText(),/16:00/);
  await choice.click();
  await fits(client,booking);
  scheduled(await submit(client,path,button(booking,'Подтвердить перенос'),'reschedule'),clientTime);
  const moved=confirmedAt(booking,clientTime);
  await moved.first().waitFor();
  assert.match(await moved.first().innerText(),/16:00.*17:00/);
  assert.equal(await confirmed.count(),0);
  await checkEvent(chat,order.id,'rescheduled');

  // The reviewer sees the released hour and moves the new booking from the task.
  await andrey.bringToFront();
  await andrey.clock.fastForward(31000);
  await schedule.locator(at+'[data-state="free"]').waitFor();
  await schedule.locator(slotAt(clientTime)+'[data-state="booked"]').waitFor();
  await andrey.locator('button[data-task-id="'+order.id+'"]').click();
  const operatorChat=andrey.getByRole('region',{name:'Чат заказа',exact:true});
  await checkEvent(operatorChat,order.id,'rescheduled');
  const panel=andrey.locator('.calendar-reviewer');
  assert.equal(await button(panel,'Отменить встречу').count(),0);
  await button(panel,'Перенести встречу').click();
  const later=panel.locator('button'+slotAt(reviewerTime));
  assert.match(await later.innerText(),/22:00/);
  await later.click();
  await fits(andrey,panel);
  scheduled(await submit(andrey,path,button(panel,'Подтвердить перенос'),'reschedule'),reviewerTime);
  await andrey.locator('.opd-agenda time[datetime="'+reviewerTime+'"]').waitFor();
  await andrey.clock.fastForward(31000);
  await panel.locator('[data-notification="accepted"]').waitFor();
  await checkEvent(operatorChat,order.id,'rescheduled',2);
  await fits(andrey,panel);

  // The open customer chat must show the operator's update without a reload.
  await client.bringToFront();
  await client.clock.fastForward(31000);
  await checkEvent(chat,order.id,'rescheduled',2);
  const latest=confirmedAt(booking,reviewerTime);
  await latest.first().waitFor();
  assert.match(await latest.first().innerText(),/18:00.*19:00/);
  assert.match(await latest.last().innerText(),/22:00.*23:00/);
  assert.equal(await moved.count(),0);
  await button(booking,'Отменить встречу').click();
  await fits(client,booking);
  const cancelled=await submit(client,path,button(booking,'Подтвердить отмену'),'cancel');
  assert.equal(cancelled.booking,null);
  assert.equal(cancelled.order.consultationStatus,'cancelled');
  assert.equal(cancelled.order.paid,true);
  assert.equal(cancelled.order.consultationAt,null);
  await booking.getByText('Встреча отменена.').waitFor();
  await checkEvent(chat,order.id,'cancelled');
  assert.equal(await latest.count(),0);
  await andrey.bringToFront();
  await andrey.clock.fastForward(31000);
  await checkEvent(operatorChat,order.id,'cancelled');

  // The same paid order can book the newly freed hour with another channel.
  await client.bringToFront();
  await booking.locator('button'+slotAt(reviewerTime)).click();
  await method.selectOption('telegram');
  scheduled(await submit(client,path,button(booking,'Подтвердить запись')),reviewerTime,'telegram');
  await checkEvent(chat,order.id,'booked',2);
  await client.reload();
  await latest.first().waitFor();
  await booking.getByText('Telegram',{exact:true}).waitFor();
  await fits(client,booking);
  assert.deepEqual(errors,[]);
  assert.deepEqual(unexpected,[]);
  console.log('Mobile consultation passed: manual publication, Bangkok to Moscow conversion, live booking, both rescheduling flows, chat notifications, cancellation and rebooking with local calendar mock.');
}finally{
  try{await browser?.close();}finally{await app.dispose();}
}
