import assert from 'node:assert/strict';
import {isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createTestApp} from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(resolve(moduleName)).href:moduleName);
const origin='https://criterion.test',app=await createTestApp({});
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
 await page.locator('.terms-confirm input').check();
 await page.getByRole('button',{name:'Выбрать пакет',exact:true}).first().click();
 const auth=page.getByRole('dialog');
 if(register){
   await auth.getByRole('tab',{name:'Регистрация'}).click();
   await auth.getByLabel('Email',{exact:true}).fill('guest@example.test');
   await auth.getByLabel('Пароль',{exact:true}).fill('Guest-Strong-Password-2026');
   await auth.getByRole('button',{name:'Создать аккаунт',exact:true}).click();
   await auth.getByRole('checkbox').check();
   await auth.getByRole('button',{name:/Перейти к документам|Продолжить/}).click();
 }else{
 await auth.locator('input[type=email]').fill('review@example.test');
 await auth.locator('input[type=password]').fill('Review-Strong-Password-2026');
 await auth.getByRole('button',{name:'Войти',exact:true}).click();
 }
 await page.locator('.order-confirmation').waitFor();
 const saved=app.database().prepare('SELECT owner,selected_package FROM documents WHERE id=?').bind(id).first();
 assert.equal(saved.selected_package,'contract');
 assert.ok(!saved.owner.startsWith('guest:'));
 console.log(register?'Mobile registration OK':'Guest preview and login OK');
 }catch(e){console.log((await page.locator('body').innerText()).slice(-810));throw e}
 await context.close();
 }
}finally{await browser.close();await app.dispose()}
