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
async function checkPost(page,path,control){
  const [response]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===path&&r.request().method()==='POST'),
    control.click(),
  ]);
  assert.ok(response.ok(),path+' returned '+response.status());
  return response.json();
}

try{
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
  const order=purchase();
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
  const iso=day+'T11:00:00.000Z',start=Date.parse(iso);
  await schedule.getByLabel('Начало по Бангкоку',{exact:true}).fill(day+'T18:00');
  const published=await checkPost(andrey,'/api/admin/schedule',button(schedule,'Опубликовать время'));
  assert.equal(published.slots.length,1);
  assert.equal(published.slots[0].start,start);
  const at='[data-slot-at="'+iso+'"]';
  await schedule.locator(at+'[data-state="free"]').waitFor();
  assert.match(await schedule.locator(at).innerText(),/18:00.*19:00/);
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
  const result=await checkPost(client,'/api/service-orders/'+order.id+'/booking',button(booking,'Подтвердить запись'));
  assert.equal(result.booking.status,'scheduled');
  assert.equal(result.booking.start,start);
  assert.equal(result.booking.zone,'Europe/Moscow');
  assert.equal(result.booking.method,'meet');
  assert.equal(result.order.consultationStatus,'scheduled');
  assert.equal(Date.parse(result.order.consultationAt),start);
  assert.equal(result.order.meetingUrl,null);
  const confirmed=booking.locator('.calendar-confirmed time[datetime="'+iso+'"]');
  await confirmed.first().waitFor();
  assert.equal(await confirmed.count(),2);
  assert.match(await confirmed.first().innerText(),/14:00.*15:00/);
  assert.match(await confirmed.last().innerText(),/18:00.*19:00/);
  assert.match(await booking.innerText(),/Вы записаны на консультацию/);
  assert.equal(await slot.count(),0);
  await fits(client,booking);
  const summary=client.getByRole('region',{name:'Ваш заказ',exact:true});
  await summary.getByText('Вы записаны на консультацию',{exact:true}).waitFor();
  const events=db.prepare("SELECT text FROM order_messages WHERE order_id=? AND author='system' AND kind='booked'")
    .bind(order.id).all().results;
  assert.equal(events.length,1);
  await chat.getByRole('group',{name:'История сообщений'}).getByText(events[0].text).waitFor();

  await andrey.bringToFront();
  await andrey.clock.fastForward(31000);
  await schedule.locator(at+'[data-state="booked"]').waitFor();
  assert.equal(await schedule.locator(at).getByRole('button',{name:/Снять с публикации/}).count(),0);
  await fits(andrey,schedule);
  await client.reload();
  await confirmed.first().waitFor();
  assert.equal(await button(booking,'Подтвердить запись').count(),0);
  assert.deepEqual(errors,[]);
  assert.deepEqual(unexpected,[]);
  console.log('Mobile consultation passed: manual publication, live updates, Bangkok to Moscow conversion, automatic booking in chat and persistence with local calendar mock.');
}finally{
  try{await browser?.close();}finally{await app.dispose();}
}
