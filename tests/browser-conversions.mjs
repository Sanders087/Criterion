import assert from 'node:assert/strict';
import {isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createTestApp} from './node-app.mjs';
const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(resolve(moduleName)).href:moduleName);
const origin='https://criterion.andreyvitko.com',sent=[];
const app=await createTestApp({bindings:{AUTH_PUBLIC_URL:origin,TBANK_ENABLED:'true',METRIKA_MEASUREMENT_TOKEN:'fixture-token',TBANK_MODE:'live',TBANK_TERMINAL_KEY:'123456789',TBANK_PASSWORD:'fixture-password',TBANK_PUBLIC_URL:origin,TBANK_RECEIPT_MODE:'bank',TBANK_TAXATION:'usn_income',TBANK_TAX:'none',TBANK_PAYMENT_METHOD:'full_payment',TBANK_PAYMENT_OBJECT:'intellectual_activity',RESEND_API_KEY:'fixture',EMAIL_FROM:'Criterion <test@example.com>'},
 fetchMock:{async dispatch(request){if(request.url==='https://securepay.tinkoff.ru/v2/Init'){const d=JSON.parse(request.body);return {status:200,body:JSON.stringify({Success:true,ErrorCode:'0',TerminalKey:d.TerminalKey,OrderId:d.OrderId,Amount:d.Amount,PaymentId:'12345',Status:'NEW',PaymentURL:'https://pay.linksecurepayment.com/test'}),headers:{'content-type':'application/json'}}}if(request.url!=='https://api.resend.com/emails')throw Error('Unexpected outbound call');sent.push(JSON.parse(request.body));return {status:200,body:JSON.stringify({id:'1a186f75-b9e8-41ba-9a81-d6d7e4f68ba2'}),headers:{'content-type':'application/json'}}}}});
const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
const allCalls=[];
async function context(){
 const c=await browser.newContext({serviceWorkers:'block',reducedMotion:'reduce'});
 await c.exposeFunction('recordMetric',args=>allCalls.push(args));
 await c.route('**/*',async route=>{
  const url=new URL(route.request().url());
  if(url.origin==='https://mc.yandex.ru')return route.fulfill({contentType:'application/javascript',body:"window.ym=(...args)=>{window.recordMetric(args.filter(v=>typeof v!=='function'));const cb=args.find(v=>typeof v==='function');if(cb)cb();};"});
  if(url.origin==='https://pay.linksecurepayment.com')return route.fulfill({contentType:'text/html',body:'Test bank'});
  if(url.origin!==origin)return route.abort();
  const cookie=await route.request().headerValue('cookie');
  const response=await route.fetch({url:app.origin+url.pathname+url.search,maxRedirects:0,headers:{...(await route.request().allHeaders()),...(cookie?{cookie}:{}),'sec-fetch-site':'same-origin'}});
  try{return await route.fulfill({response})}finally{await response.dispose()}
 });return c;
}
const email='conversion@criterion-qa.ru',password='Test-Strong-Password-2026';
try{
 const c=await context(),page=await c.newPage();
 await page.goto(origin+'/auth');
 await page.getByRole('tab',{name:'Регистрация',exact:true}).click();
 await page.getByLabel('Email',{exact:true}).fill(email);
 await page.getByLabel('Пароль',{exact:true}).fill(password);
 await page.getByRole('button',{name:'Создать аккаунт',exact:true}).click();
 await page.getByRole('heading',{name:'Сохраните резервный код'}).waitFor();
 assert.equal(allCalls.filter(x=>x[1]==='reachGoal'&&x[2]==='registration_complete').length,1);
 assert.equal(sent.length,1);
 const link=sent[0].text.match(/https:\/\/[^\s]+\/auth#[^\s]+/)[0];
 const fresh=await context(),verify=await fresh.newPage();
 await verify.goto(link);
 await verify.getByRole('button',{name:'Войти',exact:true}).waitFor();
 await verify.getByLabel('Email',{exact:true}).fill(email);
 await verify.getByLabel('Пароль',{exact:true}).fill(password);
 await verify.getByRole('button',{name:'Войти',exact:true}).click();
 await verify.getByRole('button',{name:'Email подтверждён',exact:true}).waitFor({timeout:10000}).catch(async e=>{console.log(await verify.locator('body').innerText());throw e});
 assert.ok(app.database().prepare('SELECT email_verified_at FROM accounts WHERE email=?').bind(email).first().email_verified_at);
 assert.equal(new URL(verify.url()).hash,'');
 await verify.goto(origin+'/');
 const intro=verify.getByRole('button',{name:'Разберусь самостоятельно',exact:true});await intro.waitFor();await intro.click();
 await verify.getByRole('button',{name:'Создать договор',exact:true}).click();
 await verify.getByPlaceholder('Например, дизайн сайта для «Севера»').fill('PRIVATE-CONTRACT-MARKER');
 await verify.getByRole('button',{name:'Начать составление'}).click();
 await verify.waitForURL(/document=/);
 assert.equal(allCalls.filter(x=>x[1]==='reachGoal'&&x[2]==='contract_created').length,1);
 await verify.reload();await verify.waitForLoadState('networkidle');
 assert.equal(allCalls.filter(x=>x[1]==='reachGoal'&&x[2]==='contract_created').length,1);
 const documentId=new URL(verify.url()).searchParams.get('document');
 const row=app.database().prepare('SELECT body FROM documents WHERE id=?').bind(documentId).first();
 const contract=JSON.parse(row.body);contract.sections=[{id:'subject',title:'Предмет',content:'PRIVATE-CONTRACT-MARKER'}];contract.stage='review';
 app.database().prepare("UPDATE documents SET body=?,stage='review' WHERE id=?").bind(JSON.stringify(contract),documentId).run();
 await fresh.addCookies([{name:'_ym_uid',value:'1710232430899999999',url:origin}]);
 await verify.reload();await verify.getByLabel('Я просмотрел собранные условия и готов выбрать пакет.').check();
 await verify.getByRole('button',{name:'Выбрать пакет',exact:true}).first().click();
 await verify.getByRole('button',{name:/^Оплатить /}).click();
 await verify.waitForURL('https://pay.linksecurepayment.com/test',{timeout:12000}).catch(async error=>{console.log(await verify.locator('body').innerText());console.log(app.logs());throw error});
 assert.equal(allCalls.filter(x=>x[1]==='reachGoal'&&x[2]==='checkout_started').length,1);
 assert.equal(app.database().prepare('SELECT client_id FROM metrika_payments').first().client_id,'1710232430899999999');
 const encoded=JSON.stringify(allCalls);
 assert.ok(!encoded.includes(email));assert.ok(!encoded.includes(password));assert.ok(!encoded.includes('PRIVATE-CONTRACT-MARKER'));
 assert.ok(!encoded.includes(new URL(link).hash.slice(1)));assert.ok(allCalls.filter(x=>x[1]==='init').every(x=>x[2].webvisor===false));
 await c.close();await fresh.close();
 console.log('Real registration, created document and email confirmation in a fresh browser passed; no private data sent to the mocked counter.');
}finally{await browser.close();await app.dispose()}
