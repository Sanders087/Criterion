import assert from 'node:assert/strict';
import {app,origin,session,checkout,notify,login,visible,staffPath,until,job,letters,wordHash,json,unexpected} from './delivery-fixture.mjs';

async function checkAddressLength(page,scope,label,submit){
  const field=scope.getByLabel(label,{exact:true});
  const consent=scope.getByRole('checkbox');
  // Both the full address and its 64-character prefix pass browser email validation.
  const boundary='c'.repeat(51)+'@example.test',long=boundary+'.site';
  await field.click();
  await page.keyboard.insertText(long);
  assert.equal(await field.inputValue(),long);
  const alert=scope.getByRole('alert').filter({hasText:'64'});
  await alert.waitFor();
  assert.equal(await field.getAttribute('aria-invalid'),'true');
  assert.ok((await field.getAttribute('aria-describedby')).split(' ').includes(await alert.getAttribute('id')));
  assert.ok(!(await alert.innerText()).includes('@'));
  await consent.check();
  assert.equal(await submit.isEnabled(),false);
  await field.fill(boundary);
  assert.equal(await alert.count(),0);
  assert.equal(await consent.isChecked(),false);
  await consent.check();
  assert.equal(await submit.isEnabled(),true);
}

try{
  const admin=session('admin'),corrected='customer@example.test',wrong='custmoer@example.test';
  const {pathToFileURL}=await import('node:url');
  const {isAbsolute}=await import('node:path');
  const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
  const {chromium}=await import(isAbsolute(moduleName)||moduleName.startsWith('.')?pathToFileURL(moduleName).href:moduleName);
  const browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE,headless:true});
  async function tab(cookie){
    const context=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block',reducedMotion:'reduce'});
    const [name,value]=cookie.split('=');
    await context.addCookies([{name,value,url:origin,secure:true,httpOnly:true}]);
    await context.route('**/*',async r=>{
      const u=new URL(r.request().url());if(u.origin!==origin)return r.abort();
      const response=await r.fetch({url:app.origin+u.pathname+u.search,maxRedirects:0,headers:{...(await r.request().allHeaders()),'sec-fetch-site':'same-origin'}});
      try{await r.fulfill({response})}finally{await response.dispose()}
    });
    const page=await context.newPage();page.setDefaultTimeout(7500);
    page.on('pageerror',e=>console.log(e.message.slice(0,100)));
    return page;
  }
  try{
    const first=await checkout(wrong);
    const client=await tab(first.guest);
    await client.goto(origin+'/?document='+first.doc);
    const panel=client.getByRole('complementary',{name:'Доставка договора'});
    const button=(region,name)=>region.getByRole('button',{name,exact:true});
    await button(panel,'Ошибка в адресе').click();
    await checkAddressLength(client,panel,'Верный адрес электронной почты',button(panel,'Приостановить отправку'));
    await panel.getByLabel('Верный адрес электронной почты').fill(corrected);
    await panel.getByRole('checkbox').check();
    await button(panel,'Приостановить отправку').click();
    await panel.getByText('Отправка приостановлена',{exact:true}).waitFor();
    await client.reload();
    await panel.getByText(first.id,{exact:true}).waitFor();
    await client.close();
    await notify(first);
    const buyer=await login(corrected);
    assert.equal(await visible(first,buyer),false);
    const staff=await tab(admin);
    await staff.goto(origin+'/admin?tab=orders');
    await staff.getByLabel('Поиск заказа').fill(first.id);
    await button(staff,'Найти').click();
    await button(staff,'Договор').click();
    await staff.getByText('Гостевой заказ',{exact:true}).waitFor();
    assert.equal(await staff.getByText('Аккаунт удалён',{exact:true}).count(),0);
    const settings=staff.getByRole('region',{name:'Доставка документов'});
    const act=async(name,correct)=>{
       await button(settings,name).click();
       const dialog=staff.getByRole('dialog',{name,exact:true});
       await dialog.getByLabel('Основание действия').fill('Сверка получателя по заявке клиента');
       if(correct){
          await checkAddressLength(staff,dialog,'Новый адрес доставки',button(dialog,'Подтвердить действие'));
          await dialog.getByLabel('Новый адрес доставки').fill(corrected);
          await dialog.getByRole('checkbox').check();
       }
       const [reply]=await Promise.all([staff.waitForResponse(r=>r.url().endsWith(staffPath(first))&&r.request().method()==='POST'),button(dialog,'Подтвердить действие').click()]);
       assert.equal(reply.status(),200);
       await dialog.waitFor({state:'hidden'});
    };
    await button(settings,'Исправить адрес').waitFor();
    assert.ok((await json('/api/admin/orders?status=attention',admin)).items.some(o=>o.id===first.id));
    await act('Исправить адрес',true);
    await act('Возобновить отправку',false);
    await until(()=>job(first)?.state==='accepted','confirmed delivery');
    assert.equal(await visible(first,buyer),true);
    assert.equal(letters(wrong).length,0);
    assert.equal(letters(corrected).length,1);
    assert.equal(wordHash(letters(corrected)[0]),first.sha256);
    await button(settings,'Обновить статус доставки').click();
    await settings.getByText('Почтовый сервис принял письмо',{exact:true}).waitFor();
    await settings.getByText('История доставки',{exact:true}).click();
    assert.ok(await staff.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.ok(!(await json('/api/admin/orders?status=attention',admin)).items.some(o=>o.id===first.id));
    assert.deepEqual(unexpected,[]);
    console.log('Mobile: guest hold, delayed mock payment, email verification, staff correction and release, claim, exact single DOCX passed.');
  }finally{await browser.close()}
}finally{await app.dispose()}
