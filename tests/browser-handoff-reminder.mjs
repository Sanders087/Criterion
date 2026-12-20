import assert from 'node:assert/strict';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {app,origin,reviewer,account,purchase,cookies,letters,unexpected,db} from './handoff-fixture.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
let browser;
try{
  const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(moduleName).href:moduleName);
  browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE,headless:true});
  const context=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block',reducedMotion:'reduce'});
  account(reviewer);
  const order=purchase('mobile');
  const [name,value]=cookies.get(reviewer).split('=');
  await context.addCookies([{name,value,url:origin,secure:true,httpOnly:true}]);
  await context.route('**/*',async r=>{
    const u=new URL(r.request().url());
    if(u.origin!==origin)return r.abort();
    const response=await r.fetch({url:app.origin+u.pathname+u.search,maxRedirects:0,
      headers:{...(await r.request().allHeaders()),'sec-fetch-site':'same-origin'}});
    try{await r.fulfill({response});}finally{await response.dispose();}
  });
  const errors=[];
  const page=await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+'/admin?tab=tasks&task='+order.id);
  const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
  const panel=page.locator('.opd-handoff-reminder');
  const notify=button(panel,'Напомнить клиенту');
  await notify.click();
  const dialog=page.getByRole('dialog');
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(letters(order.name).length,0);
  await notify.click();
  const [response]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===order.task&&r.request().method()==='POST'),
    button(dialog,'Отправить напоминание').click()]);
  assert.equal(response.status(),200);
  assert.deepEqual(Object.keys(response.request().postDataJSON()).sort(),['action','requestId']);
  await panel.locator('.opd-reminder-last').waitFor();
  await button(page,'Обновить статус').click();
  await panel.locator('.opd-reminder-last[data-state="accepted"]').waitFor();
  await panel.locator('.opd-reminder-next time[datetime]').waitFor();
  assert.ok(await notify.isDisabled());
  assert.equal(letters(order.name).length,1);
  assert.ok(!((await page.locator('body').innerText()).includes('PRIVATE_CONTRACT')));
  assert.equal(db.prepare('SELECT snapshot FROM order_reviews WHERE order_id=?').bind(order.id).first().snapshot,null);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  assert.deepEqual(errors,[]);
  assert.deepEqual(unexpected,[]);
  console.log('Mobile handoff reminder passed: cancellation, confirmation, receipt, cooldown and privacy.');
}finally{
  try{await browser?.close();}finally{await app.dispose();}
}
