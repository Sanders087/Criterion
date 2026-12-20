import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)||moduleName.startsWith('.')?pathToFileURL(resolve(moduleName)).href:moduleName);
const owner='customer',admin='reviewer',errors=[],outbound=[];
const app=await createTestApp({localOrigin:true,bindings:{CRITERION_ADMIN_IDS:admin,CRITERION_REVIEWER_ID:admin},
  fetchMock:{dispatch({url}){outbound.push(new URL(url).origin);throw new Error('No external deliveries');}}});
const db=app.database(),origin=app.origin,orderId=randomUUID(),clip=randomUUID();
const pack=packageById('video'),doc=makeContract('sale','form','Оборудование для мастерской');
const body='Поставка двух станков в течение пяти рабочих дней.';
const note='Проверьте сроки в первой редакции.',reason='Возвращена стоимость видеоразбора по соглашению сторон';
const hash=value=>createHash('sha256').update(value).digest('hex');
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const region=(scope,name)=>scope.getByRole('region',{name,exact:true});
let browser;

// Reopen a historical partial refund with no allocation. Both the signed pair
// and a published clip exist on disk, so hiding missing files cannot pass.
function purchase(){
  const paid=Date.now()-60000,issued=paid+1000;
  doc.stage='review';doc.revision=1;
  doc.sections=[{id:'term',title:'Поставка',content:body}];
  doc.versions.push(snapshot(doc,'Черновик'));
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'paid',?)`).bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,pack.id).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,payment_id,status,status_rank,
    created_at,updated_at,package_snapshot,video_upload_id,fulfillment_revision)
    VALUES(?,?,?,?,?,'fixture','1234','PARTIAL_REFUNDED',30,?,?,?,?,2)`)
    .bind(orderId,doc.id,owner,doc.id,pack.amount,paid,issued+2,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Учебный пример']}),clip).run();
  for(const [status,amount,at] of [['CONFIRMED',pack.amount,paid],['PARTIAL_REFUNDED',10000,issued+2]])
    db.prepare('INSERT INTO payment_events VALUES(?,?,?,?,?)').bind(randomUUID(),orderId,status,amount,at).run();
  const version=JSON.stringify({number:1,title:doc.title,at:doc.createdAt,sections:doc.sections});
  db.prepare(`INSERT INTO order_reviews(order_id,reviewer_id,state,paid_at,due_at,submitted_at,version_number,snapshot)
    VALUES(?,?,'issued',?,?,?,1,?)`).bind(orderId,admin,paid,paid+172800000,paid+1,version).run();
  db.prepare(`INSERT INTO review_approvals(order_id,number,revision,reviewer_id,recipient,token,request_id,confirmed_at,body)
    VALUES(?,1,1,?,?,?,?,?,?)`).bind(orderId,admin,owner+'@example.test',randomUUID(),randomUUID(),issued,version).run();
  const word=Buffer.from('PK fixture'),pdf=Buffer.from('%PDF-fixture'),video=Buffer.alloc(64);
  db.prepare('INSERT INTO review_issues VALUES(?,1,?,?,?,?)').bind(orderId,word,pdf,hash(word),hash(pdf)).run();
  db.prepare(`INSERT INTO order_video_uploads(id,order_id,actor,version,size,mime,created_at,circle,published_at,duration_ms,expires_at)
    VALUES(?,?,?,1,?,'video/mp4',?,1,?,1000,?)`).bind(clip,orderId,admin,video.length,issued,issued+1,issued+90*86400000).run();
  db.prepare('INSERT INTO order_video_chunks VALUES(?,0,?)').bind(clip,video).run();
  db.prepare(`INSERT INTO order_messages(order_id,seq,author,kind,text,created_at,issue_number,video_id) VALUES
    (?,1,'reviewer','text',?,?,NULL,NULL),(?,2,'system','issue','Готов комплект',?,1,NULL),
    (?,3,'system','video','Видео опубликовано',?,NULL,?)`).bind(orderId,note,paid+2,orderId,issued,orderId,issued+1,clip).run();
}

async function session(actor,width){
  const token=randomBytes(32).toString('hex'),now=Date.now();
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(actor,actor+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(hash(token),actor,now+600000).run();
  const context=await browser.newContext({viewport:{width,height:844},locale:'ru-RU',serviceWorkers:'block',reducedMotion:'reduce'});
  context.setDefaultTimeout(18000);
  await context.addCookies([{name:'__Host-criterion_session',value:token,url:origin.replace('http:','https:'),httpOnly:true,secure:true}]);
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin===origin)return route.continue();
    outbound.push(url.origin);return route.abort();
  });
  const page=await context.newPage();
  page.on('pageerror',err=>errors.push(err.message));
  return page;
}

try{
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
  const [customer,staff]=await Promise.all([session(owner,390),session(admin,1280)]);
  purchase();
  await Promise.all([customer.goto(origin+'/documents'),staff.goto(origin+'/admin?tab=orders')]);
  await button(customer,'Разберусь самостоятельно').click();
  await customer.getByRole('link',{name:doc.title,exact:true}).click();
  const chat=region(customer,'Чат заказа');
  const media=customer.locator('video,[data-clip],a[href*="/video"]');
  await chat.getByText(note,{exact:true}).waitFor();
  await customer.getByText(/Уточняем состав услуг после частичного возврата/).first().waitFor();
  assert.equal(await customer.getByText(body,{exact:true}).count(),0);
  assert.equal(await button(customer,'Word').count(),0);
  assert.equal(await media.count(),0);
  assert.equal(await chat.locator('a[href*="/issues/"]').count(),0);

  await button(staff,pack.name).click();
  const panel=region(region(staff,'Карточка заказа'),'Сверка частичного возврата');
  const proceed=button(panel,'Проверить решение');
  const checkbox=name=>panel.getByRole('checkbox',{name,exact:true});
  await checkbox('Видеоразбор').check();
  assert.equal(await checkbox('Договор и правки').isChecked(),false);
  assert.equal(await checkbox('Проверка и подписанные документы').isChecked(),false);
  assert.equal(await proceed.isEnabled(),false);
  await panel.getByLabel('Основание решения',{exact:true}).fill(reason);
  await proceed.click();
  const dialog=staff.getByRole('dialog',{name:'Подтвердить изменение доступа'});
  await dialog.getByText('Видеоразбор',{exact:true}).waitFor();
  await button(dialog,'Назад').click();
  assert.equal(db.prepare('SELECT count(*) n FROM refund_decisions').first().n,0);
  await proceed.click();
  const [saved]=await Promise.all([
    staff.waitForResponse(r=>new URL(r.url()).pathname==='/api/admin/orders/'+orderId+'/refund-access'&&r.request().method()==='POST'),
    button(dialog,'Подтвердить сверку').click(),
  ]);
  assert.equal(saved.status(),200);
  assert.deepEqual((await saved.json()).revoked,['video']);
  await panel.getByRole('heading',{name:'Сверка завершена'}).waitFor();
  await panel.getByText('История сверок',{exact:true}).click();
  await panel.getByText('Основание · '+reason,{exact:true}).waitFor();
  assert.equal(db.prepare('SELECT count(*) n FROM refund_decisions').first().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM admin_bank_commands').first().n,0);

  await customer.bringToFront();
  await customer.locator('.contract-section').getByText(body,{exact:true}).waitFor();
  await button(customer,'Word').waitFor();
  const results=region(customer,'Ваш заказ');
  await results.getByText('Доступ закрыт после возврата.',{exact:true}).waitFor();
  await chat.getByText(note,{exact:true}).waitFor();
  for(const entry of [region(customer,'Проверенные договоры'),chat]){
    for(const name of ['Скачать Word','Скачать PDF'])await entry.getByRole('link',{name,exact:true}).waitFor();
  }
  assert.equal(await media.count(),0);
  assert.ok(!(await customer.locator('body').innerText()).includes(reason));
  const stale='/api/service-orders/'+orderId+'/video?clip='+clip+'&download=1';
  assert.equal(await customer.evaluate(async url=>(await fetch(url)).status,stale),404);
  const reply='Вижу готовый договор, спасибо.';
  await chat.getByRole('textbox',{name:'Сообщение',exact:true}).fill(reply);
  await button(chat,'Отправить сообщение').click();
  await chat.getByText(reply,{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  assert.deepEqual(outbound,[]);
  console.log('Refund browser passed: admin confirmation, preserved contract, issue downloads and chat, revoked clip and blocked stale download.');
}finally{
  try{await browser?.close();}finally{await app.dispose();}
}
