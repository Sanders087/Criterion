import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)||moduleName.startsWith('.')?pathToFileURL(resolve(moduleName)).href:moduleName);
const origin='https://criterion.test',owner='client',reviewer='andrey';
const first='Согласован срок поставки в пять рабочих дней.';
const latest='Партия товара будет доставлена в течение двух недель.';
const errors=[],unexpected=[];
const app=await createTestApp({
  bindings:{CRITERION_REVIEWER_ID:reviewer,CRITERION_ORDER_OPERATORS:reviewer},
  fetchMock:{async dispatch({url}){unexpected.push(new URL(url).origin);throw new Error('No external providers in browser tests');}},
});
const db=app.database(),cookies=new Map();
let browser;

function account(id){
  const token=randomBytes(32).toString('hex'),now=Date.now();
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),id,now+600000).run();
  cookies.set(id,token);
}

function purchase(packageId){
  const pack=packageById(packageId);
  const doc=makeContract('sale','form',packageId==='video'?'Поставка оборудования':'Поставка мебели');
  doc.stage='review';
  doc.revision=3;
  for(const [text,label] of [[first,'Первый черновик'],[latest,'Ручные правки']]){
    doc.sections=[{id:'term',title:'Срок поставки',content:text}];
    doc.versions.push(snapshot(doc,label));
  }
  const id=randomUUID(),paidAt=Date.now()-60000,dueAt=paidAt+172800000;
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'paid',?)`).bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,packageId).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?)`).bind(id,doc.id,owner,doc.id,pack.amount,paidAt,paidAt,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Тестовый заказ']})).run();
  db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)').bind(id,paidAt,dueAt).run();
  return {id,doc,dueAt};
}

// Each actor has a separate cookie jar. Browser requests to the synthetic HTTPS
// origin are forwarded exclusively to the ephemeral loopback server.
async function session(actor,width){
  const context=await browser.newContext({viewport:{width,height:844},serviceWorkers:'block',reducedMotion:'reduce'});
  context.setDefaultTimeout(12000);
  await context.addCookies([{name:'__Host-criterion_session',value:cookies.get(actor),url:origin,httpOnly:true,secure:true}]);
  await context.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==origin){
      unexpected.push(url.origin);
      return route.abort();
    }
    const response=await route.fetch({url:app.origin+url.pathname+url.search,maxRedirects:0,
      headers:{...(await req.allHeaders()),'sec-fetch-site':'same-origin'}});
    try{await route.fulfill({response});}finally{await response.dispose();}
  });
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  return page;
}

const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const review=page=>page.getByRole('region',{name:'Проверка договора',exact:true});
async function fits(page){
  const {width,content}=await page.evaluate(()=>({width:window.innerWidth,content:document.documentElement.scrollWidth}));
  assert.ok(content<=width+1,'Page width '+content+' exceeds viewport '+width);
}
async function transition(page,id,control,method){
  const [response]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/api/service-orders/'+id+'/review'&&r.request().method()===method),
    control.click(),
  ]);
  assert.equal(response.status(),200,method+' review');
  return response.request().postDataJSON();
}

async function scenario(width,packageId){
  const {id,doc,dueAt}=purchase(packageId);
  const [client,operator]=await Promise.all([session(owner,width),session(reviewer,width)]);
  const task=button(operator,'Открыть задачу — '+doc.title);
  const card=review(operator),start=button(card,'Взять в работу');
  const panel=review(client);
  const choose=panel.getByLabel('Версия для проверки');
  const confirm=panel.getByRole('checkbox',{name:/Подтверждаю выбор версии/});
  const send=button(panel,'Отправить Андрею');
  try{
    await Promise.all([client.goto(origin+'/documents'),operator.goto(origin+'/admin')]);
    await button(client,'Разберусь самостоятельно').click();
    await client.getByRole('link',{name:doc.title,exact:true}).click();
    await client.waitForURL(u=>u.searchParams.get('document')===doc.id);
    await choose.waitFor();
    assert.equal(await choose.inputValue(),'2');
    assert.ok(await send.isDisabled());
    await panel.getByText(latest,{exact:true}).waitFor();
    await confirm.check();
    assert.ok(await send.isEnabled());
    await choose.selectOption('1');
    assert.ok(!await confirm.isChecked());
    assert.ok(await send.isDisabled());
    await button(panel,'Посмотреть текст версии').click();
    const preview=panel.getByRole('article',{name:'Текст выбранной версии'});
    await preview.getByText(first,{exact:true}).waitFor();
    assert.ok(!(await preview.innerText()).includes(latest));
    await fits(client);

    // Prior to submission the operator sees the deadline but has no document access.
    await task.click();
    await card.locator('[data-review="waiting"]').waitFor();
    assert.equal(await start.count(),0);
    assert.equal(await card.getByRole('link',{name:'Скачать договор Word'}).count(),0);
    assert.ok(!(await card.innerText()).includes(first));
    await fits(operator);
    await confirm.check();
    const body=await transition(client,id,send,'POST');
    assert.match(body.requestId,/^[a-f0-9-]{36}$/i);
    assert.deepEqual(body,{number:1,revision:doc.revision,requestId:body.requestId});
    await panel.getByText('Версия 1 отправлена Андрею',{exact:true}).waitFor();
    assert.equal(await choose.count(),0);
    await button(panel,'Открыть отправленную версию').click();
    const sent=panel.getByRole('article',{name:'Отправленная версия'});
    await sent.getByText(first,{exact:true}).waitFor();
    assert.ok(!(await sent.innerText()).includes(latest));

    await operator.reload();
    await operator.getByLabel('Этап исполнения').selectOption('submitted');
    await task.click();
    await card.locator('[data-review="submitted"]').waitFor();
    await card.getByRole('heading',{name:'Версия №1'}).waitFor();
    const excerpt=card.getByRole('region',{name:'Начало переданного договора'});
    await excerpt.getByText(first,{exact:false}).waitFor();
    assert.ok(!(await excerpt.innerText()).includes(latest));
    assert.equal(await card.getByRole('link',{name:'Скачать договор Word'}).getAttribute('href'),
      '/api/service-orders/'+id+'/document');
    await fits(operator);
    assert.deepEqual(await transition(operator,id,start,'PATCH'),{action:'start'});
    await card.locator('[data-review="working"]').waitFor();
    assert.equal(await start.count(),0);
    await client.reload();
    await panel.getByText('Андрей проверяет договор',{exact:true}).waitFor();
    assert.equal(await send.count(),0);
    await fits(client);
    const row=db.prepare('SELECT * FROM order_reviews WHERE order_id=?').bind(id).first();
    assert.equal(row.reviewer_id,reviewer);
    assert.equal(row.version_number,1);
    assert.equal(row.request_id,body.requestId);
    assert.equal(row.due_at,dueAt);
    assert.equal(row.state,'working');
    assert.deepEqual(JSON.parse(row.snapshot).sections,doc.versions[0].sections);
  }finally{
    await Promise.all([client,operator].map(async page=>{
      await page.context().unrouteAll({behavior:'wait'});
      await page.context().close();
    }));
  }
}

try{
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
  account(owner);
  account(reviewer);
  await scenario(390,'video');
  await scenario(1280,'consultation');
  assert.deepEqual(unexpected,[]);
  assert.deepEqual(errors,[]);
  console.log('Review handoff passed: mobile and desktop, explicit version selection, operator access and transfer to working state.');
}finally{
  try{await browser?.close();}finally{await app.dispose();}
}
