import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)||moduleName.startsWith('.')?pathToFileURL(resolve(moduleName)).href:moduleName);
const owner='client',reviewer='andrey',admin='observer',errors=[],unexpected=[];
const app=await createTestApp({localOrigin:true,
  bindings:{CRITERION_REVIEWER_ID:reviewer,CRITERION_ORDER_OPERATORS:reviewer,CRITERION_ADMIN_IDS:admin,CRITERION_CALENDAR_MODE:'mock'},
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
  const covered=await control.evaluate(node=>{
    if(!node.closest('.consultation-booking'))return false;
    const rect=node.getBoundingClientRect();
    const help=document.querySelector('.criterion-guide-controls')?.getBoundingClientRect();
    return !!help && rect.left<help.right && rect.right>help.left && rect.top<help.bottom && rect.bottom>help.top;
  });
  assert.equal(covered,false,'The floating help control covers a consultation confirmation');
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

// Only the isolated fixture moves in time. Keep millisecond precision so the
// two different published slots do not collide when run in the same minute.
function shiftStart(id){
  const start=Date.now()-16*60000;
  const iso=new Date(start).toISOString();
  db.writeTransaction(()=>{
    const row=db.prepare("SELECT slot_id,event_id FROM consultation_bookings WHERE order_id=? AND status='scheduled'").bind(id).first();
    assert.ok(row);
    assert.equal(db.prepare('UPDATE consultation_slots SET start_at=? WHERE id=?').bind(start,row.slot_id).run().meta.changes,1);
    assert.equal(db.prepare('UPDATE consultation_bookings SET start_at=? WHERE order_id=?').bind(start,id).run().meta.changes,1);
    assert.equal(db.prepare('UPDATE payment_orders SET consultation_at=? WHERE id=?').bind(iso,id).run().meta.changes,1);
    assert.equal(db.prepare('UPDATE calendar_mock_events SET start_at=?,end_at=? WHERE id=?')
      .bind(start,start+3600000,row.event_id).run().meta.changes,1);
  });
  return iso;
}

async function verifyPlanning(andrey,schedule) {
  const path='/api/admin/schedule';
  const dateAt=n=>new Date(Date.now()+n*86400000).toISOString().slice(0,10);
  const instant=(date,time)=>Date.parse(date+'T'+time+':00+07:00');
  const at=(date,time)=>slotAt(new Date(instant(date,time)).toISOString());
  const press=name=>button(schedule,name).click();
  const send=name=>submit(andrey,path,button(schedule,name));
  const open=async()=>{
    await andrey.goto(origin+'/admin?tab=tasks');
    await schedule.locator('summary').click();
    await button(schedule,'Один час').waitFor();
  };
  await andrey.setViewportSize({width:320,height:780});
  await open();
  await press('По датам');
  await press('Предпросмотр');
  await schedule.getByText('Выберите хотя бы одну дату.').waitFor();
  const first=dateAt(6),second=dateAt(7);
  for(const date of [first,second])await schedule.locator('button[data-date="'+date+'"]').click();
  await press('Добавить интервал');
  await schedule.getByLabel('Начало интервала 2').fill('15:00');
  await schedule.getByLabel('Конец интервала 2').fill('16:00');
  const preview=await send('Предпросмотр');
  assert.deepEqual(preview.batch.map(row=>row.start),[first,second].flatMap(d=>['10:00','11:30','15:00'].map(t=>instant(d,t))));
  assert.ok(preview.batch.every(row=>row.state==='available'));
  assert.equal(await schedule.locator(at(first,'10:00')).count(),0);
  await button(schedule,'Опубликовать часы (6)').waitFor();
  await fits(andrey,schedule);
  await schedule.getByLabel('Начало интервала 2').fill('14:30');
  assert.equal(await button(schedule,'Опубликовать часы (6)').count(),0,'edited times require a fresh preview');
  await send('Предпросмотр');
  const published=await send('Опубликовать часы (6)');
  assert.equal(published.batch.filter(row=>row.state==='added').length,6);
  await schedule.locator(at(second,'14:30')).waitFor();

  await press('По неделям');
  const recurring=dateAt(5),closed=dateAt(12);
  const weekday=new Date(recurring+'T00:00Z').getUTCDay()||7;
  await schedule.getByRole('group',{name:'Дни недели'}).getByRole('button').nth(weekday-1).click();
  await schedule.getByLabel('День без записи').fill(closed);
  await press('Добавить дату');
  const week=await send('Предпросмотр');
  assert.equal(week.batch.find(row=>row.start===instant(recurring,'10:00')).state,'available');
  assert.equal(week.batch.find(row=>row.start===instant(closed,'10:00')).state,'closed');
  await button(schedule,'Сохранить график').waitFor();
  await fits(andrey,schedule);
  const saved=await send('Сохранить график');
  assert.deepEqual(saved.plan.weekly,[{day:weekday,from:'10:00',to:'13:00'}]);
  assert.deepEqual(saved.plan.closedDates,[closed]);
  await schedule.locator(at(recurring,'10:00')).waitFor();
  assert.equal(await schedule.locator(at(closed,'10:00')).count(),0);

  // Another administrator can inspect the reviewer's schedule from a phone.
  // Only the reviewer may publish, preview edits or withdraw hours.
  const viewer=await session(admin,320,'Europe/Moscow');
  const methods=[];
  viewer.on('request',req=>{
    if(new URL(req.url()).pathname===path)methods.push(req.method());
  });
  try{
    await viewer.goto(origin+'/admin?tab=tasks');
    const panel=viewer.locator('details.consultation-schedule');
    await panel.locator('summary').filter({hasText:'Время консультаций'}).click();
    const list=panel.getByRole('list',{name:'Опубликованное время'});
    await list.locator(at(recurring,'10:00')+'[data-state="free"]').waitFor();
    const text=await panel.innerText();
    assert.match(text,/Только просмотр/);
    assert.match(text,/Недельный график[\s\S]*10:00–13:00/);
    assert.match(text,/Дни без записи/);
    assert.ok(await panel.locator('time[datetime="'+closed+'"]').isVisible());
    assert.equal(await list.locator(at(closed,'10:00')).count(),0);
    assert.match(await list.locator(at(first,'14:30')).innerText(),/14:30.*15:30/);
    assert.equal(await panel.locator('input,select,textarea,form').count(),0);
    assert.equal(await panel.locator('button').count(),1);
    await fits(viewer,panel);
    const [refresh]=await Promise.all([
      viewer.waitForResponse(r=>new URL(r.url()).pathname===path),
      button(panel,'Обновить расписание').click(),
    ]);
    assert.equal((await refresh.json()).readOnly,true);
    assert.ok(methods.length>=2&&methods.every(method=>method==='GET'));
  }finally{await viewer.context().close();}

  await andrey.setViewportSize({width:1280,height:840});
  await open();
  await press('По датам');
  assert.ok(await schedule.locator('button[data-date="'+closed+'"]').isDisabled());
  await press('По неделям');
  await press('Убрать выходной '+closed);
  await send('Предпросмотр');
  await send('Сохранить график');
  await schedule.locator(at(closed,'10:00')).waitFor();
  await press('Убрать интервал 1');
  const changes=await send('Предпросмотр');
  assert.equal(changes.batch.filter(item=>item.state==='withdrawn').length,4);
  await fits(andrey,schedule);
  const stopped=await send('Сохранить без регулярных часов');
  assert.deepEqual(stopped.plan.weekly,[]);
  await schedule.locator(at(closed,'10:00')).waitFor({state:'detached'});
  await schedule.locator(at(first,'10:00')).waitFor();
  await press('Один час');
  await fits(andrey,schedule);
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
  const notice=andrey.locator('.opd-deadlines [data-service="consultation"] .opd-late-meeting');
  await notice.waitFor();
  assert.match(await notice.innerText(),/16:00 МСК/);
  const panel=andrey.locator('.calendar-reviewer');
  assert.equal(await button(panel,'Отменить встречу').count(),0);
  await button(panel,'Перенести встречу').click();
  const later=panel.locator('button'+slotAt(reviewerTime));
  assert.match(await later.innerText(),/22:00/);
  await later.click();
  await fits(andrey,panel);
  scheduled(await submit(andrey,path,button(panel,'Подтвердить перенос'),'reschedule'),reviewerTime);
  await andrey.locator('.opd-agenda time[datetime="'+reviewerTime+'"]').waitFor();
  assert.match(await notice.innerText(),/18:00 МСК/);
  await andrey.clock.fastForward(31000);
  await panel.locator('[data-notification="accepted"]').waitFor();
  await checkEvent(operatorChat,order.id,'rescheduled',2);
  await fits(andrey,panel);

  // The open customer chat must show the operator's update without a reload.
  await client.bringToFront();
  await client.clock.fastForward(31000);
  await checkEvent(chat,order.id,'rescheduled',2);
  const appointment=client.locator('.customer-appointment time[datetime="'+reviewerTime+'"]');
  await appointment.waitFor();
  assert.match(await appointment.textContent(),/18:00/);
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

  async function markAbsent(status){
    const started=shiftStart(order.id);
    await andrey.bringToFront();
    await andrey.goto(origin+'/admin?tab=tasks&task='+order.id);
    await andrey.locator('.opd-agenda time[datetime="'+started+'"]').waitFor();
    const mark=button(panel,'Отметить неявку');
    await mark.click();
    await button(panel,'Оставить как есть').click();
    assert.equal(db.prepare('SELECT consultation_status FROM payment_orders WHERE id=?').bind(order.id).first().consultation_status,'scheduled');
    await mark.click();
    await fits(andrey,panel);
    const result=await submit(andrey,path,button(panel,'Подтвердить неявку'),'no_show');
    assert.equal(result.order.consultationStatus,status);
    assert.equal(result.freeRescheduleAvailable,status==='no_show');
    assert.equal(result.order.paid,true);
    assert.equal(result.order.complete,false);
    const stored=db.prepare('SELECT status,consultation_status FROM payment_orders WHERE id=?').bind(order.id).first();
    assert.equal(stored.status,'CONFIRMED');
    assert.equal(stored.consultation_status,status);
    await andrey.locator('.calendar-reviewer[data-booking-status="'+status+'"]').waitFor();
    assert.equal(await mark.count(),0);
    await andrey.clock.fastForward(6000);
    await checkEvent(operatorChat,order.id,status);
    await client.bringToFront();
    await client.clock.fastForward(31000);
    await checkEvent(chat,order.id,status);
    await booking.locator('.calendar-confirmed[data-booking-status="'+status+'"]').waitFor();
    assert.equal(await button(booking,'Отметить неявку').count(),0);
    await fits(client,booking);
  }

  // The first absence allows one free move to the originally published hour.
  await markAbsent('no_show');
  const free=button(booking,'Перенести бесплатно');
  await free.click();
  await slot.click();
  await button(booking,'Оставить как есть').click();
  await free.click();
  await slot.click();
  await fits(client,booking);
  const replacement=await submit(client,path,button(booking,'Подтвердить перенос'),'reschedule');
  scheduled(replacement,iso,'telegram');
  assert.equal(replacement.freeRescheduleAvailable,false);
  await confirmed.first().waitFor();
  assert.equal(await free.count(),0);

  // A second absence requires a human decision. The order and chat stay open.
  await markAbsent('manual_review');
  await client.reload();
  const manual=booking.locator('.calendar-confirmed[data-booking-status="manual_review"]');
  await manual.waitFor();
  await booking.getByText('Напишите Андрею в чат. Он решит с вами, как поступить дальше.').waitFor();
  assert.equal(await free.count(),0);
  assert.equal(await move.count(),0);
  assert.equal(await button(booking,'Отменить встречу').count(),0);
  assert.equal(await booking.locator('button[data-slot-at]').count(),0);
  const message='Андрей, как договориться о новом времени консультации?';
  await chat.getByRole('textbox',{name:'Сообщение',exact:true}).fill(message);
  await submit(client,'/api/service-orders/'+order.id+'/messages',button(chat,'Отправить сообщение'));
  await chat.getByText(message,{exact:true}).waitFor();
  await andrey.bringToFront();
  await andrey.clock.fastForward(6000);
  await operatorChat.getByText(message,{exact:true}).waitFor();
  await button(panel,'Перенести встречу').waitFor();
  await fits(andrey,panel);
  assert.equal(db.prepare('SELECT count(*) n FROM payment_orders WHERE document_id=(SELECT document_id FROM payment_orders WHERE id=?)')
    .bind(order.id).first().n,1);
  await verifyPlanning(andrey,schedule);
  assert.deepEqual(errors,[]);
  assert.deepEqual(unexpected,[]);
  console.log('Mobile consultation passed: publication, read-only admin schedule, time zones, live booking, rescheduling, cancellation, rebooking, one free move after absence and chat-based review after a second absence with local calendar mock.');
}finally{
  try{await browser?.close();}finally{await app.dispose();}
}
