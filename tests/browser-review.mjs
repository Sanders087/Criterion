import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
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
 const created=await api('/api/documents','POST',{kind:'services',mode:'form',title:'Договор проверки печати'},201);
 const contract=JSON.parse(app.database().prepare('SELECT body FROM documents WHERE id=?').bind(created.id).first().body);
 contract.stage='review';
 contract.facts={partyA:'ООО «Пример»',partyB:'ИП Тестовый'};
 contract.sections=[
  {id:'parties',title:'Стороны договора',content:'Москва, 10 декабря 2026 года.\nИсполнитель: ООО «Пример».\nЗаказчик: ИП Тестовый.'},
  {id:'subject',title:'Предмет договора',content:Array.from({length:28},(_,i)=>`${i+1}. Исполнитель готовит материалы в согласованный срок. Заказчик проверяет результат и передаёт замечания. Стороны фиксируют согласованные изменения письменно.`).join('\n\n')},
  {id:'obsolete',title:'Устаревший раздел',content:'REMOVE-ME'},
 ];
 contract.versions=[{number:1,at:new Date().toISOString(),label:'Первый черновик',sections:structuredClone(contract.sections),issues:[]}];
 app.database().prepare("UPDATE documents SET body=?,stage='review',billing_state='legacy' WHERE id=?").bind(JSON.stringify(contract),created.id).run();
 const context=await browser.newContext({serviceWorkers:'block',reducedMotion:'reduce'});
 await context.addCookies([{name:cookie.split('=')[0],value:cookie.split('=')[1],url:origin,secure:true,httpOnly:true}]);
 await context.route('**/*',async route=>{
  const u=new URL(route.request().url());if(u.origin!==origin)return route.abort();
  const response=await route.fetch({url:app.origin+u.pathname+u.search,maxRedirects:0,headers:{...(await route.request().allHeaders()),'sec-fetch-site':'same-origin'}});
  try{await route.fulfill({response})}finally{await response.dispose()}
 });
 const page=await context.newPage();page.setDefaultTimeout(12000);
 await page.goto(origin+'/?document='+created.id);
 await page.getByRole('button',{name:'Редактировать',exact:true}).waitFor();
 const welcome=page.getByRole('button',{name:'Разберусь самостоятельно',exact:true});if(await welcome.isVisible())await welcome.click();
 assert.match(await page.title(),/Criterion 1\.20/);
 assert.equal(await page.getByText('Рабочее пространство',{exact:true}).count(),0);
 assert.equal(await page.getByRole('navigation',{name:'Навигация по страницам'}).getByRole('link',{name:'Мои документы'}).getAttribute('href'),'/documents');
 await page.getByRole('button',{name:'Редактировать',exact:true}).click();
 await page.getByRole('button',{name:'Добавить раздел',exact:true}).click();
 await page.getByLabel('Название раздела 4',{exact:true}).fill('Дополнительные условия');
 await page.getByLabel('Текст раздела 4',{exact:true}).fill('Сохранённый новый раздел. Конец договора.');
 await page.getByRole('button',{name:'Удалить раздел «Устаревший раздел»',exact:true}).click();
 await page.getByRole('button',{name:'Подтвердить удаление',exact:true}).click();
 await page.getByRole('button',{name:'Сохранить',exact:true}).click();
 await page.getByRole('button',{name:'Редактировать',exact:true}).waitFor();
 await page.reload();await page.getByRole('button',{name:'Редактировать',exact:true}).waitFor();
 assert.equal(await page.locator('.contract-section').count(),3);
 assert.equal(await page.locator('.contract-content').getByText('REMOVE-ME').count(),0);
 await page.getByRole('heading',{name:'Дополнительные условия',exact:true}).waitFor();
 let saved=await api('/api/documents/'+created.id);
 assert.equal(saved.versions.length,2);assert.equal(saved.sections.at(-1).title,'Дополнительные условия');
 assert.equal(saved.versions[0].sections.at(-1).id,'obsolete');
 // Cancel does not persist structural edits.
 await page.getByRole('button',{name:'Редактировать',exact:true}).click();
 await page.getByRole('button',{name:'Добавить раздел',exact:true}).click();
 await page.getByRole('button',{name:'Отменить',exact:true}).click();
 assert.equal(await page.locator('.contract-section').count(),3);
 // Print the real rendered contract, including a long section spanning pages.
 await mkdir('tmp/pdfs',{recursive:true});
 for(const [label,width] of [['desktop',1280],['mobile',390]]){
  await page.setViewportSize({width,height:900});await page.emulateMedia({media:'print'});
  const style=await page.locator('.contract-content p').first().evaluate(el=>({font:getComputedStyle(el).fontSize,line:getComputedStyle(el).lineHeight,align:getComputedStyle(el).textAlign}));
  assert.equal(style.font,'16px');assert.ok(parseFloat(style.line)>=22);assert.equal(style.align,'left');
  assert.equal(await page.locator('.contract-paper').evaluate(el=>getComputedStyle(el).borderTopWidth),'0px');
  assert.equal(await page.locator('.topbar').isVisible(),false);
  await page.pdf({path:`tmp/pdfs/review-${label}.pdf`,preferCSSPageSize:true,printBackground:true});
 }
 await page.emulateMedia({media:'screen'});
 await page.screenshot({path:'tmp/pdfs/review-mobile.png',fullPage:true});
 // The API also permits a one-section contract, rejects empty/duplicate structures,
 // and retains optimistic concurrency and restoration of the original version.
 const path='/api/documents/'+created.id;
 await api(path,'PATCH',{action:'edit',revision:saved.revision,sections:[]},400);
 await api(path,'PATCH',{action:'edit',revision:saved.revision,sections:[saved.sections[0],saved.sections[0]]},400);
 saved=await api(path,'PATCH',{action:'edit',revision:saved.revision,sections:[saved.sections[0]]});
 await page.reload();await page.getByRole('button',{name:'Редактировать',exact:true}).click();
 assert.equal(await page.getByRole('button',{name:'Удалить раздел «Стороны договора»',exact:true}).isDisabled(),true);
 await page.getByRole('button',{name:'Отменить',exact:true}).click();
 await api(path,'PATCH',{action:'edit',revision:saved.revision-1,sections:saved.sections},409);
 saved=await api(path,'PATCH',{action:'restore',revision:saved.revision,version:1});
 assert.deepEqual(saved.sections,contract.sections);
 // The actual logout screen and browser session must both work.
 await page.goto(origin+'/auth?logout=1');await page.getByRole('button',{name:'Выйти',exact:true}).click();
 await page.waitForURL(origin+'/');
 const state=await page.evaluate(async()=>await (await fetch('/api/auth')).json());assert.equal(state.user,null);
 const publicState=await api('/api/auth');assert.equal(publicState.user,null,'the old server session must be revoked');
 await context.unrouteAll({behavior:'wait'});
 await context.close();
 console.log('Review browser checks passed: add/remove/save/cancel/history/restore, validation, concurrency, A4 print on desktop/mobile, navigation, version, real logout.');
}finally{await browser.close();await app.dispose()}
