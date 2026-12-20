import assert from 'node:assert/strict';
import {isAbsolute,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {createTestApp,createFetchMock} from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(resolve(moduleName)).href:moduleName);
// Both the site and the analytics endpoint are simulated. No live credentials.
const origin='https://criterion.andreyvitko.com', goals=[],sent=[];
const mock=createFetchMock();
mock.get('https://mc.yandex.ru').intercept({path:'/collect',method:'POST'}).reply(200,req=>{
 goals.push(Object.fromEntries(new URLSearchParams(req.body)));
 return '<!-- OK -->';
}).persist();
mock.get('https://api.resend.com').intercept({path:'/emails',method:'POST'}).reply(200,req=>{
 sent.push(JSON.parse(req.body));return JSON.stringify({id:crypto.randomUUID()});
}).persist();
const app=await createTestApp({fetchMock:mock,bindings:{
 RESEND_API_KEY:'fixture-mail',EMAIL_FROM:'Criterion <mail@example.test>',
 AUTH_PUBLIC_URL:origin,METRIKA_MEASUREMENT_TOKEN:'test-only',CRITERION_GUEST_CLEANUP_ENABLED:'true'
}});
const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
let cookie='';
async function api(path,method='GET',body,status=200){
 const r=await app.dispatchFetch(origin+path,{method,headers:{Origin:origin,cookie,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
 const d=await r.json();assert.equal(r.status,status,JSON.stringify(d));
 if(r.headers.has('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];return d;
}
try{
 await api('/api/auth','POST',{action:'register',email:'review@example.test',password:'Review-Strong-Password-2026'});
 for(const register of [false,true]){
 const context=await browser.newContext({viewport:register?{width:390,height:844}:{width:1280,height:800},serviceWorkers:'block',reducedMotion:'reduce'});
 await context.addCookies([{name:'_ym_uid',value:'1710232430899999999',url:origin}]);
 const initial=goals.filter(hit=>hit.ea==='contract_created').length;
 await context.route('**/*',async route=>{
  const u=new URL(route.request().url());if(u.origin!==origin)return route.abort();
  const response=await route.fetch({url:app.origin+u.pathname+u.search,maxRedirects:0,headers:{...(await route.request().allHeaders()),'sec-fetch-site':'same-origin'}});
  try{await route.fulfill({response})}finally{await response.dispose()}
 });
 const page=await context.newPage();page.setDefaultTimeout(12000);
 page.on('pageerror',e=>console.log(e.message));
 try {
 await page.goto(origin+'/');
 await page.getByRole('button',{name:'Разберусь самостоятельно',exact:true}).click();
 await page.getByRole('button',{name:'Создать договор',exact:true}).click();
 await page.getByRole('button',{name:'Начать составление'}).click();
 await page.waitForURL(/document=/);
 const id=new URL(page.url()).searchParams.get('document');
 assert.equal(goals.filter(hit=>hit.ea==='contract_created').length,initial+1);
 const row=app.database().prepare('SELECT owner,body FROM documents WHERE id=?').bind(id).first();
 assert.match(row.owner,/^guest:/);
 const draft=JSON.parse(row.body);
 draft.sections=[{id:'parties',title:'Стороны',content:'Первая сторона'},{id:'subject',title:'Предмет',content:'Последний абзац'}];
 draft.stage='review';
 app.database().prepare("UPDATE documents SET body=?,stage='review' WHERE id=?").bind(JSON.stringify(draft),id).run();
 await page.reload();
 const paper=page.locator('.draft-preview');
 await paper.getByText('Последний абзац').waitFor();
 assert.equal(await paper.locator('section').count(),2);
 assert.equal(await paper.evaluate(e=>getComputedStyle(e).userSelect),'none');
 await page.emulateMedia({media:'print'});assert.equal(await paper.isVisible(),false);
 await page.emulateMedia({media:'screen'});
 assert.equal(await page.getByRole('button',{name:'Проверить оплату'}).count(),0);
 assert.equal(await page.getByText(/Оплата пока недоступна/).count(),0);
 await page.locator('.terms-confirm input').check();
 await page.getByRole('button',{name:'Выбрать пакет',exact:true}).first().click();
 await page.locator('.order-confirmation').waitFor();
 const address=page.getByLabel('На какой адрес отправить готовый договор?');
 await address.fill('wrong@example.test');
 await page.getByRole('button',{name:'Изменить',exact:true}).click();
 assert.ok(await address.evaluate(input=>input===document.activeElement));
 assert.equal(await page.getByRole('button',{name:'Ошибка в адресе'}).count(),0);
 await address.fill(register?'new@example.test':'review@example.test');
 assert.equal(await page.locator('input[type=password]').count(),0);
 await page.getByRole('button',{name:'Сменить пакет'}).click();
 await page.locator('.package-card').first().getByRole('button').click();
 assert.equal(await address.inputValue(),register?'new@example.test':'review@example.test');
 const saved=app.database().prepare('SELECT owner,selected_package FROM documents WHERE id=?').bind(id).first();
 assert.equal(saved.selected_package,'contract');
 assert.ok(saved.owner.startsWith('guest:'));
 assert.equal(goals.filter(hit=>hit.ea==='contract_created').length,initial+1);
 for(const goal of goals){
   assert.deepEqual(Object.keys(goal).sort(),['cid','dl','ea','et','ms','t','tid']);
   assert.equal(goal.dl,origin+'/');
   assert.ok(!JSON.stringify(goal).includes(id));
 }
 // Isolate the correction UI from payment and delivery providers. Test the
 // mobile paid order and desktop active checkout, including a lost reply.
 const orderId=crypto.randomUUID(),deliveryPath='/api/documents/'+id+'/delivery';
 const attempts=[];
 let held=false;
 const purchase=()=>({
  ...draft,id,guest:true,selectedPackage:'contract',billing:{deliveryHeld:held,state:register?'paid':'unpaid',
    locked:!register,price:19900,aiRemaining:2,...(!register?{activePayment:{packageId:'contract',name:'Договор',
      deliveryEmail:'original@example.test',url:null}}:{})},
  order:{id:orderId,documentId:id,version:0,paid:register,paymentStatus:register?'CONFIRMED':'NEW',complete:register,
    snapshot:{id:'contract',name:'Договор',amount:19900,contents:['Договор'],terms:[]}},
 });
 await page.route(origin+'/api/documents/'+id,route=>route.fulfill({json:purchase()}));
 await page.route(origin+'/api/payments/status',route=>route.fulfill({json:{document:purchase(),status:'NEW'}}));
 await page.route(origin+deliveryPath,async route=>{
   const request=route.request();
   attempts.push({method:request.method(),body:request.postDataJSON()});
   if(attempts.length===1)return route.abort();
   held=true;
   return route.fulfill({json:{held,orderId}});
 });
 await page.reload();
 const delivery=page.locator('.delivery-correction');
 await delivery.getByRole('button',{name:'Ошибка в адресе'}).click();
 const correction=delivery.getByLabel('Верный адрес электронной почты');
 const pause=delivery.getByRole('button',{name:'Приостановить отправку'});
 await correction.fill('correct@example.test');
 assert.equal(await pause.isDisabled(),true);
 await delivery.getByRole('checkbox').check();
 await pause.click();
 await delivery.getByRole('alert').waitFor();
 await pause.click();
 await delivery.getByText('Отправка приостановлена',{exact:true}).waitFor();
 assert.equal(attempts.length,2);
 assert.deepEqual(attempts[0],attempts[1]);
 assert.equal(attempts[0].method,'POST');
 assert.match(attempts[0].body.requestId,/^[a-f0-9-]{36}$/);
 assert.deepEqual(attempts[0].body,{email:'correct@example.test',confirmed:true,requestId:attempts[0].body.requestId});
 assert.ok(!page.url().includes('correct'));
 await page.reload();
 await delivery.getByText(orderId,{exact:true}).waitFor();
 assert.equal(await delivery.getByRole('link').getAttribute('href'),'/auth');
 await delivery.getByRole('button',{name:'Указать другой адрес'}).click();
 assert.equal(await correction.inputValue(),'');
 await correction.fill('changed@example.test');
 await delivery.getByRole('checkbox').check();
 await correction.fill('new-correct@example.test');
 assert.equal(await delivery.getByRole('checkbox').isChecked(),false);
 await delivery.getByRole('checkbox').check();
 await delivery.getByRole('button',{name:'Обновить запрос'}).click();
 await correction.waitFor({state:'detached'});
 assert.equal(attempts.length,3);
 assert.notEqual(attempts[0].body.requestId,attempts[2].body.requestId);
 assert.equal(attempts[2].body.email,'new-correct@example.test');
 assert.ok(await delivery.evaluate(node=>node.scrollWidth<=node.clientWidth+1));

 // Verify the self-service login in a fresh user flow with the provider intercepted.
 await page.goto(origin+'/auth');
 if(register)await page.getByRole('tab',{name:'Регистрация',exact:true}).click();
 await page.getByRole('button',{name:register?'Создать аккаунт без пароля':'Войти без пароля',exact:true}).click();
 const recipient=register?'new@example.test':'passwordless@example.test';
 await page.getByLabel('Email',{exact:true}).fill(recipient);
 await page.getByRole('button',{name:'Отправить ссылку'}).click();
 await page.getByRole('heading',{name:'Проверьте почту'}).waitFor();
 const loginMessage=()=>sent.find(item=>item.to.includes(recipient)&&item.text.includes('/auth#action=login&token='));
 const deadline=Date.now()+5000;
 while(!loginMessage()&&Date.now()<deadline)await delay(20);
 const link=loginMessage()?.text.match(/https:\/\/[^\s]+\/auth#action=login&token=[0-9a-f]{64}/)?.[0];
 assert.ok(link);
 if(register)await page.goto(origin+'/?screen=home');
 await page.goto(link);
 const redeem=page.getByRole('button',{name:'Войти по ссылке',exact:true});
 await redeem.waitFor();
 assert.equal(new URL(page.url()).hash,'');
 await redeem.click();
 await page.waitForURL(origin+'/documents');
 console.log(register?'Mobile email registration OK':'Desktop guest checkout and email login OK');
 }catch(e){console.log('Guest flow failed during',register?'registration':'login');throw e}
 await context.close();
 }
 // With opt-in cleanup, only expired unpaid guest rows are removed.
 const draftRequest=()=>app.dispatchFetch(origin+'/api/documents',{method:'POST',headers:{
  Origin:origin,'Content-Type':'application/json','X-Criterion-Guest':'1'
 },body:JSON.stringify({kind:'sale',mode:'form'})});
 const old=await (await draftRequest()).json();
 const db=app.database();
 db.prepare('UPDATE documents SET created_at=?').bind(new Date(Date.now()-86401000).toISOString()).run();
 assert.equal((await draftRequest()).status,201);
 assert.equal(db.prepare('SELECT count(*) AS n FROM documents WHERE id=?').bind(old.id).first().n,0);
 assert.equal(db.prepare("SELECT count(*) AS n FROM documents WHERE owner LIKE 'guest:%'").first().n,1);
}finally{await browser.close();await app.dispose()}
