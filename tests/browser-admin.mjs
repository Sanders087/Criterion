import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { demoContract } from '../lib/criterion/domain.ts';
import { createTestApp } from './node-app.mjs';
import { bindingsGoogle, calendarFake } from './google-fixture.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE || 'playwright';
const {chromium}=await import(isAbsolute(moduleName) || moduleName.startsWith('.') ? pathToFileURL(resolve(moduleName)).href : moduleName);
const browser=await chromium.launch({headless:true, executablePath:process.env.BROWSER_EXECUTABLE || undefined});
const unexpected=[], errors=[];
const password='Admin-Synthetic-Browser-Test-2026';
const email=role=>role+'@example.test';
const videoOrder='video-browser-fixture', title='Тестовый договор для проверки панели';
const packageName='Договор с видеоразбором';
const consultationTitle='Аренда мастерской и консультация';
const readyTitle='Черновик готов к составлению';
let app;

async function session(role,width=1280) {
  const context=await browser.newContext({viewport:{width,height:820},reducedMotion:'reduce',serviceWorkers:'block'});
  context.setDefaultTimeout(12000);
  await context.route('**/*',route=>{
    if (new URL(route.request().url()).origin===app.origin) return route.continue();
    unexpected.push(new URL(route.request().url()).origin);
    return route.abort();
  });
  const page=await context.newPage();
  page.on('pageerror',err=>errors.push(err.message));
  if (role) {
    await page.goto(app.origin+'/auth');
    await page.getByLabel('Email',{exact:true}).fill(email(role));
    await page.getByPlaceholder('Ваш пароль').fill(password);
    await page.getByRole('button',{name:'Войти',exact:true}).click();
    await page.waitForURL(app.origin+'/documents');
    await page.getByRole('button',{name:'Разберусь самостоятельно',exact:true}).click();
  }
  return {context,page};
}

async function read(page,path) {
  return page.evaluate(async path=>{
    const response=await fetch(path,{cache:'no-store'});
    return {status:response.status,body:await response.json()};
  },path);
}
function nav(page) { return page.getByRole('navigation',{name:'Разделы управления'}); }
async function fits(page) {
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth+1),'whole panel must fit viewport');
}
async function tab(page,name) {
  await nav(page).getByRole('link',{name,exact:true}).click();
  await nav(page).locator('a[aria-current="page"]').filter({hasText:name}).waitFor();
}
async function checkAccountManagement(page) {
  await tab(page,'Пользователи');
  await page.getByLabel('Поиск пользователя').fill(email('managed'));
  await page.getByRole('button',{name:'Найти',exact:true}).click();
  await page.getByRole('button',{name:email('managed'),exact:true}).click();
  const controls=page.getByRole('region',{name:'Управление аккаунтом'});
  const action=async (name,commit)=>{
    await controls.getByRole('button',{name,exact:true}).click();
    const dialog=page.getByRole('dialog',{name,exact:true});
    assert.equal(await dialog.getByRole('button',{name,exact:true}).isEnabled(),false);
    if(!commit){await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});return;}
    await dialog.getByRole('combobox',{name:'Основание'}).selectOption('test_cleanup');
    await dialog.getByRole('button',{name,exact:true}).click();
    await dialog.waitFor({state:'hidden'});
  };
  await action('Заблокировать вход',false);
  await controls.getByText('Действует',{exact:true}).waitFor();
  await action('Заблокировать вход',true);
  await controls.getByText('Вход заблокирован',{exact:true}).waitFor();
  await action('Разблокировать вход',true);
  await controls.getByText('Действует',{exact:true}).waitFor();
  await action('Архивировать аккаунт',true);
  await controls.getByText('В архиве',{exact:true}).waitFor();
  await action('Восстановить из архива',true);
  await controls.getByText('Действует',{exact:true}).waitFor();
  await action('Архивировать аккаунт',true);
  await action('Удалить аккаунт навсегда',true);
  await page.getByText('Аккаунт удалён.',{exact:true}).waitFor();
  assert.equal((await read(page,'/api/admin/users/managed')).status,404);
}

// A paid fixture uses the real local delivery API. No mail is queued by these checks.
async function checkDeliveryControls(page) {
  await page.setViewportSize({width:360,height:800});
  await tab(page,'Заказы');
  await page.getByLabel('Поиск заказа').fill(videoOrder);
  await page.getByRole('button',{name:'Найти',exact:true}).click();
  await page.getByRole('button',{name:packageName,exact:true}).click();
  const panel=page.getByRole('region',{name:'Доставка документов'});
  const endpoint='/api/admin/orders/'+videoOrder+'/delivery';
  const reviewer=async(title,expected)=>{
    await panel.getByRole('button',{name:title,exact:true}).click();
    const modal=page.getByRole('dialog',{name:title,exact:true});
    const submit=modal.getByRole('button',{name:'Подтвердить действие'});
    assert.equal(await submit.isEnabled(),false);
    const reason=modal.getByLabel('Основание действия');
    await reason.fill(email('customer'));
    assert.equal(await submit.isEnabled(),false);
    await reason.fill('Проверка почтовой очереди');
    assert.equal(await submit.isEnabled(),true);
    await fits(page);
    const [response]=await Promise.all([page.waitForResponse(r=>r.url().endsWith(endpoint)&&r.request().method()==='POST'),submit.click()]);
    assert.equal(response.status(),200);
    const command=response.request().postDataJSON();
    assert.equal(command.confirmed,true);
    assert.equal(command.action,expected?'hold':'resume');
    assert.equal('email' in command,false);
    assert.equal((await response.json()).held,expected);
    await modal.waitFor({state:'hidden'});
    await panel.getByRole('button',{name:expected?'Возобновить отправку':'Приостановить отправку',exact:true}).waitFor();
    await fits(page);
  };
  await reviewer('Приостановить отправку',true);
  await reviewer('Возобновить отправку',false);
  await panel.getByText('История доставки',{exact:true}).click();
  assert.equal(await panel.getByText('Проверка почтовой очереди',{exact:true}).count(),2);
  assert.equal(await panel.getByText(email('customer')).count(),0);
  await page.setViewportSize({width:1280,height:820});
}

// Verify the production confirmation UI against a simulated bank order; no provider call is possible.
async function checkPaymentConfirmation(page) {
  const orderPath='/api/admin/orders/'+videoOrder;
  const fixture=(await read(page,orderPath)).body;
  const detailUrl=app.origin+orderPath;
  let command, pending=false;
  const detail=()=>({...fixture,paymentManagement:{pending,actions:pending?[]:['refund']}});
  await page.route(detailUrl,route=>route.fulfill({json:detail()}));
  await page.route(detailUrl+'/manage',route=>{
    command=route.request().postDataJSON();pending=true;
    return route.fulfill({status:202,json:detail()});
  });
  try {
    await tab(page,'Платежи');
    await page.getByLabel('Поиск заказа').fill(videoOrder);
    await page.getByRole('button',{name:'Найти',exact:true}).click();
    await page.getByRole('button',{name:packageName,exact:true}).click();
    const controls=page.getByRole('region',{name:'Управление платежом'});
    const button=controls.getByRole('button',{name:'Вернуть оплату полностью'});
    await button.click();
    const dialog=page.getByRole('dialog',{name:'Вернуть оплату полностью'});
    await dialog.getByText(videoOrder,{exact:true}).waitFor();
    await dialog.getByRole('button',{name:'Назад',exact:true}).click();
    assert.equal(command,undefined);
    await button.click();
    await dialog.getByRole('button',{name:'Подтвердить полный возврат'}).click();
    await controls.getByText(/Банк уточняет результат предыдущей операции/).waitFor();
    assert.equal(await button.count(),0);
    assert.equal(command.action,'refund');assert.equal(command.confirmed,true);
    assert.equal(command.expectedAmount,fixture.amount);assert.equal(command.expectedStatus,fixture.status);
    assert.match(command.requestId,/^[a-f0-9-]{36}$/);
  } finally {await page.unroute(detailUrl+'/manage');await page.unroute(detailUrl);}
}
async function testVideoPurchase(admin,customer,fixture) {
  const bankRequests=[];
  customer.on('request',req=>{
    if(['/api/payments/checkout','/api/payments/status','/api/payments/cancel'].includes(new URL(req.url()).pathname))bankRequests.push(req.url());
  });
  await tab(admin,'Заказы');
  await admin.getByText('Создать тестовый заказ',{exact:true}).click();
  await admin.locator('details[open]').getByRole('combobox',{name:/Пакет/}).selectOption('contract');
  await admin.getByLabel('ID клиента',{exact:false}).fill('customer');
  const [created]=await Promise.all([
    admin.waitForResponse(r=>new URL(r.url()).pathname==='/api/admin/test-orders' && r.request().method()==='POST'),
    admin.getByRole('button',{name:'Создать заказ',exact:true}).click(),
  ]);
  assert.equal(created.status(),201);
  const {documentId}=await created.json();
  const card=admin.getByRole('region',{name:'Карточка заказа'});
  await card.getByRole('button',{name:'Отменить тестовую оплату'}).waitFor();
  assert.equal(await card.getByRole('region',{name:'Доставка документов'}).count(),0);
  await card.getByRole('button',{name:'Отменить тестовую оплату'}).click();
  await card.getByText('Тестовая оплата отменена.',{exact:true}).waitFor();

  await customer.goto(app.origin+'/documents');
  const link=customer.locator('a.cdoc-row').filter({hasText:'Тестовый заказ'}).filter({hasText:'без списания'});
  assert.equal(await link.getAttribute('href'),'/?document='+documentId);
  const documentTitle=await link.locator('strong').innerText();
  await link.click();
  const checkout=customer.getByRole('region',{name:'Тестовый заказ'});
  await checkout.getByText('Тестовая оплата отменена.',{exact:false}).waitFor();
  await checkout.getByRole('button',{name:'Выбрать пакет',exact:true}).click();
  const choosePack=async name=>checkout.getByRole('article').filter({has:customer.getByRole('heading',{name,exact:true})})
    .getByRole('button',{name:'Выбрать пакет',exact:true}).click();
  await choosePack('Договор');
  const switchButton=checkout.getByRole('button',{name:'Сменить пакет',exact:true});
  await switchButton.waitFor();
  const active=app.database().prepare('SELECT id FROM payment_orders WHERE active_document=? AND is_test=1').bind(documentId).first();
  assert.ok(active);
  const [cancelled]=await Promise.all([
    customer.waitForResponse(r=>new URL(r.url()).pathname==='/api/payments/test/'+active.id&&r.request().method()==='POST'),
    switchButton.click(),
  ]);
  assert.equal(cancelled.status(),200);
  assert.equal(cancelled.request().postDataJSON().action,'cancel');
  await checkout.locator('[data-guide="packages"]').waitFor();
  const previous=app.database().prepare('SELECT status,active_document FROM payment_orders WHERE id=?').bind(active.id).first();
  assert.deepEqual({...previous},{status:'CANCELED',active_document:null});
  await choosePack(packageName);
  await checkout.getByRole('button',{name:'Подтвердить тестовую оплату'}).waitFor();
  await customer.reload();
  await checkout.getByRole('heading',{name:packageName}).waitFor();
  await checkout.getByRole('button',{name:'Подтвердить тестовую оплату'}).click();
  const results=customer.getByRole('region',{name:'Ваш заказ'});
  await results.getByText('ТЕСТОВЫЙ ЗАКАЗ',{exact:true}).waitFor();
  await results.getByText('Тестовая оплата подтверждена',{exact:false}).waitFor();
  assert.equal(await customer.getByRole('button',{name:'Внести правки с ИИ'}).count(),0);

  await results.getByRole('checkbox',{name:/Подтверждаю выбор версии/}).check();
  await results.getByRole('button',{name:'Отправить Андрею'}).click();
  await results.getByRole('button',{name:'Открыть отправленную версию'}).waitFor();
  await tab(admin,'Мои задачи');
  await admin.getByRole('button',{name:'Открыть задачу — '+documentTitle,exact:true}).click();
  await admin.getByText('Тестовый заказ · без списания',{exact:true}).waitFor();
  const order=(await read(customer,'/api/documents/'+documentId)).body.order;
  assert.ok(order.isTest&&order.paid&&order.review.status==='submitted');
  const endpoint='/api/service-orders/'+order.id;
  const task=admin.getByRole('region',{name:'Проверка договора',exact:true});
  assert.equal(await admin.getByLabel('Выдать подписанный PDF',{exact:false}).count(),0);
  await task.getByRole('button',{name:'Взять в работу',exact:true}).click();
  await task.getByRole('button',{name:'Открыть редактор',exact:true}).click();
  const editor=admin.getByRole('dialog',{name:'Редактор договора'});
  await editor.getByRole('combobox',{name:'Оглавление'}).selectOption('parties');
  const parties=demoContract().sections.find(section=>section.id==='parties');
  assert.equal(await editor.getByRole('textbox',{name:'Текст раздела',exact:true}).inputValue(),parties.content);
  assert.equal(await editor.getByRole('textbox',{name:'Заголовок раздела'}).count(),0);
  assert.ok(await editor.getByRole('button',{name:'Сохранить правки'}).isDisabled());
  await editor.getByRole('button',{name:'Предпросмотр выдачи'}).click();
  const preview=editor.getByRole('region',{name:'Предпросмотр выдачи'});
  await preview.getByText(/Тестовый заказ.*макет/).waitFor();
  await preview.getByText(email('customer'),{exact:true}).waitFor();
  const paper=preview.getByRole('article',{name:'Договор без печати и подписи'});
  assert.equal(await paper.getByRole('heading',{name:parties.title,exact:true}).count(),0);
  assert.ok((await paper.innerText()).includes('Договор № ДЕМО-2026/12'));
  const issue=preview.getByRole('button',{name:'Подтвердить выдачу'});
  assert.ok(await issue.isDisabled());
  await preview.getByRole('checkbox',{name:/Подтверждаю выдачу комплекта/}).check();
  const [approved]=await Promise.all([
    admin.waitForResponse(r=>new URL(r.url()).pathname===endpoint+'/issue'&&r.request().method()==='POST'),
    issue.click(),
  ]);
  assert.equal(approved.status(),200);
  const {approval}=await approved.json();
  assert.equal(approval.number,1);
  assert.equal(approval.revision,0,'A tester can issue the original contract without editing');
  await editor.getByText('Выдача подтверждена',{exact:true}).waitFor();
  await editor.getByRole('button',{name:'Закрыть редактор'}).click();
  const bundle=scope=>scope.getByRole('region',{name:'Проверенные договоры'}).getByRole('article',{name:'Комплект №1'});
  await bundle(admin).waitFor();
  assert.equal(await admin.getByLabel('Заменить подписанный PDF',{exact:false}).count(),0);
  assert.equal(await admin.getByRole('link',{name:'Скачать выданный PDF'}).count(),0);
  assert.equal(await admin.getByRole('combobox',{name:'Способ выдачи'}).count(),0);
  assert.equal(await admin.getByLabel('Ссылка на персональное видео').count(),0);
  await admin.getByLabel('Файл видео',{exact:false}).setInputFiles(fixture);
  await admin.getByRole('button',{name:'Выдать видео',exact:true}).click();
  await admin.getByText('Видео загружено и доступно клиенту.',{exact:true}).waitFor();
  await results.getByRole('button',{name:'Обновить статус'}).click();
  await results.getByText('Все результаты получены',{exact:false}).waitFor();
  for(const scope of [admin,results]){
    for(const [name,type] of [['Скачать Word','word'],['Скачать PDF','pdf']]){
      const link=bundle(scope).getByRole('link',{name,exact:true});
      assert.equal(await link.getAttribute('href'),endpoint+'/issues/1/'+type);
    }
  }
  assert.equal(await results.getByRole('link',{name:'Скачать подписанный PDF'}).count(),0);
  assert.equal(await results.getByRole('button',{name:'Исправить мою ошибку'}).count(),0);
  assert.equal(await results.locator('video').count(),0);
  await customer.bringToFront();
  await results.getByRole('button',{name:'Перейти к видео',exact:true}).click();
  const circle=customer.locator('#order-chat li[data-clip]');
  await customer.waitForFunction(()=>document.activeElement?.classList.contains('circle-toggle'));
  assert.equal(await customer.locator('video').count(),1);
  await circle.getByRole('button',{name:'Воспроизвести',exact:true}).click();
  await customer.waitForFunction(()=>{
    const node=document.querySelector('#order-chat li[data-clip] video');
    return node?.currentTime>0 && node.videoWidth===96;
  });
  // Operator controls no longer offer an external link, even when replacing a video.
  await customer.locator('#order-chat li[data-clip] video').waitFor();
  assert.equal(await admin.getByRole('combobox',{name:'Способ выдачи'}).count(),0);
  assert.equal(await admin.getByLabel('Ссылка на персональное видео').count(),0);
  assert.equal(await admin.getByRole('button',{name:'Выдать ссылку',exact:true}).count(),0);
  assert.equal(await results.getByRole('link',{name:'Открыть персональное видео',exact:true}).count(),0);
  assert.deepEqual(bankRequests,[]);
}
try {
  const google=calendarFake();
  app=await createTestApp({localOrigin:true,fetchMock:google,bindings:{
    ...bindingsGoogle,
    CRITERION_REVIEW_MARK_BASE64:readFileSync(new URL('./fixtures/review-test.png',import.meta.url),'base64'),
    CRITERION_REVIEWER_ID:'admin', CRITERION_ADMIN_IDS:'admin', CRITERION_SUPPORT_IDS:'support', CRITERION_ORDER_OPERATORS:'operator',
  }});
  const db=app.database(),now=Date.now();
  for(const role of ['customer','support','operator','admin','managed']){
    const salt=randomBytes(32).toString('hex'), hash=pbkdf2Sync(password,salt,100000,32,'sha256').toString('hex');
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at,email_verified_at) VALUES(?,?,?,?,?,?,?)')
      .bind(role,email(role),hash,salt,'fixture',now,now).run();
  }
  const doc=demoContract();
  doc.id=randomUUID();doc.title=title;
  db.prepare('INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(doc.id,'customer',title,doc.kind,doc.stage,JSON.stringify(doc),doc.createdAt,doc.updatedAt,'paid').run();
  const snapshot={id:'video',name:packageName,amount:99900,signature:true,video:true,consultationMinutes:0,
    contents:['Тестовый договор'],terms:['Сохранённые условия тестового заказа']};
  db.prepare('INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at,package_snapshot,video_url) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .bind(videoOrder,doc.id,'customer',99900,'fixture','CONFIRMED',now,now,JSON.stringify(snapshot),'https://video.example.test/legacy').run();

  function createCustomerDocument(name,stage){
    const fixture=demoContract();fixture.id=randomUUID();fixture.title=name;fixture.stage=stage;
    if(stage==='ready')fixture.sections=[];
    db.prepare('INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state) VALUES(?,?,?,?,?,?,?,?,?)')
      .bind(fixture.id,'customer',name,fixture.kind,stage,JSON.stringify(fixture),fixture.createdAt,fixture.updatedAt,stage==='ready'?'unpaid':'paid').run();
    return fixture;
  }
  const readyDoc=createCustomerDocument(readyTitle,'ready');
  const consultDoc=createCustomerDocument(consultationTitle,'review');
  const consultationId='appointment-fixture', appointmentPackage={...snapshot,id:'consultation',name:'Договор с консультацией',
    video:false,consultationMinutes:60,amount:199900};
  db.prepare('INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at,package_snapshot,signature_file) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .bind(consultationId,consultDoc.id,'customer',appointmentPackage.amount,'fixture','CONFIRMED',now,now,JSON.stringify(appointmentPackage),Buffer.from('%PDF-1.7 fixture')).run();

  const guest=await session(null);
  await guest.page.goto(app.origin+'/documents');
  await guest.page.waitForURL(/\/auth\?/);
  assert.equal(new URL(guest.page.url()).searchParams.get('return_to'),'/documents');
  await guest.page.goto(app.origin+'/admin');
  await guest.page.waitForURL(/\/auth\?/);
  assert.equal(new URL(guest.page.url()).searchParams.get('return_to'),'/admin');
  await guest.context.close();

  const customer=await session('customer',390);
  await customer.page.getByRole('heading',{name:'Мои документы',level:1}).waitFor();
  assert.equal(await customer.page.getByRole('heading',{level:1}).count(),1);
  assert.equal(await customer.page.locator('.dashboard').count(),0);
  const firstRow=customer.page.locator('.cdoc-row').first();
  await firstRow.waitFor();
  assert.ok(await firstRow.evaluate(row=>{
    const bounds=row.getBoundingClientRect();
    return window.scrollY===0 && bounds.top>=0 && bounds.bottom<=window.innerHeight;
  }),'the first contract is visible on mobile without scrolling');

  const newTitle='Новый договор из библиотеки';
  await customer.page.getByRole('button',{name:'Создать договор',exact:true}).click();
  const form=customer.page.getByRole('dialog',{name:'Новый договор'});
  await form.getByRole('textbox').fill(newTitle);
  await form.getByRole('button',{name:'Начать составление',exact:true}).click();
  await customer.page.waitForURL(u=>u.pathname==='/' && Boolean(u.searchParams.get('document')));
  const newId=new URL(customer.page.url()).searchParams.get('document');
  assert.ok(![doc.id,readyDoc.id,consultDoc.id].includes(newId));
  await customer.page.getByRole('heading',{name:newTitle,level:1}).waitFor();
  assert.equal((await read(customer.page,'/api/documents/'+newId)).body.title,newTitle);
  await customer.page.getByRole('button',{name:'К документам',exact:true}).click();
  await customer.page.waitForURL(app.origin+'/documents');
  await customer.page.getByRole('link',{name:newTitle,exact:true}).waitFor();
  await customer.page.getByRole('button',{name:'В работе',exact:true}).click();
  const readyLink=customer.page.getByRole('link',{name:new RegExp(readyTitle)});
  await readyLink.waitFor();
  const docSearch=customer.page.getByLabel('Поиск документов');
  await docSearch.fill('НЕТ-ТАКОГО-ДОГОВОРА');
  await customer.page.getByRole('heading',{name:'Договоры не найдены'}).waitFor();
  await customer.page.getByRole('button',{name:'Сбросить фильтры',exact:true}).click();
  assert.equal(await docSearch.inputValue(),'');
  await customer.page.getByRole('button',{name:'В работе',exact:true}).click();
  await docSearch.fill('ГОТОВ К СОСТАВЛЕНИЮ');
  await readyLink.click();
  await customer.page.waitForURL(u=>u.searchParams.get('document')===readyDoc.id);
  await customer.page.getByRole('button',{name:'К документам',exact:true}).or(customer.page.getByRole('link',{name:'К документам',exact:true})).first().click();
  await customer.page.waitForURL(app.origin+'/documents');
  await readyLink.waitFor();
  assert.equal(await docSearch.inputValue(),'ГОТОВ К СОСТАВЛЕНИЮ');
  assert.equal(await customer.page.getByRole('button',{name:'В работе',exact:true}).getAttribute('aria-pressed'),'true');
  await fits(customer.page);
  await customer.page.goto(app.origin+'/admin');
  assert.equal(await nav(customer.page).count(),0);
  assert.equal((await read(customer.page,'/api/admin/orders')).status,403);

  const cabinet=app.origin+'/?document='+doc.id;
  await customer.page.goto(cabinet);
  const oldLink=customer.page.getByRole('link',{name:'Открыть персональное видео'});
  await oldLink.waitFor();
  const oldPath=await oldLink.getAttribute('href');
  assert.ok(oldPath.startsWith('/api/service-orders/'+videoOrder+'/video?link='));
  assert.doesNotMatch(decodeURIComponent(oldPath),/video\.example\.test/);
  assert.equal(await oldLink.getAttribute('target'),'_blank');
  assert.match(await oldLink.getAttribute('rel'),/\bnoreferrer\b/);
  assert.equal(await oldLink.getAttribute('referrerpolicy'),'no-referrer');
  // Inspect the authenticated redirect from the local server. Never open the remote host.
  async function oldVideo(){
    const cookies=await customer.context.cookies();
    return fetch(app.origin+oldPath,{redirect:'manual',headers:{cookie:cookies.map(c=>c.name+'='+c.value).join('; ')}});
  }
  const redirect=await oldVideo();
  assert.equal(redirect.status,302);
  assert.equal(redirect.headers.get('location'),'https://video.example.test/legacy');
  assert.equal(redirect.headers.get('referrer-policy'),'no-referrer');
  assert.match(redirect.headers.get('cache-control')||'',/no-store/);
  await redirect.body?.cancel();

  const operator=await session('operator',390);
  const op=operator.page;
  await op.goto(app.origin+'/admin');
  assert.deepEqual(await nav(op).getByRole('link').allTextContents(),['Мои задачи']);
  await op.getByRole('heading',{name:title}).waitFor();
  await fits(op);
  await op.getByLabel('Этап исполнения').selectOption('signature');
  await op.getByRole('searchbox').fill('ДОГОВОР ДЛЯ ПРОВЕРКИ');
  await op.getByRole('button',{name:'Найти',exact:true}).click();
  await op.getByRole('button',{name:'Открыть задачу — '+title,exact:true}).click();
  await op.getByRole('heading',{name:title,level:1}).waitFor();
  await fits(op);
  await op.getByRole('button',{name:'К очереди'}).click();
  await op.waitForFunction(id=>document.activeElement?.getAttribute('data-task-id')===id,videoOrder);
  assert.equal(await op.getByRole('searchbox').inputValue(),'ДОГОВОР ДЛЯ ПРОВЕРКИ');
  await op.keyboard.press('Enter');
  await op.getByRole('heading',{name:title,level:1}).waitFor();
  const mediaEndpoint='/api/service-orders/'+videoOrder+'/video';
  let chunkAttempts=0;
  await op.route('**'+mediaEndpoint,async route=>{
    if (route.request().method()==='PUT' && ++chunkAttempts===1) {
      // The first acknowledgement is lost after the server saves the bytes.
      const saved=await route.fetch();
      assert.equal(saved.ok(),true);
      return route.fulfill({status:503,body:'temporarily unavailable'});
    }
    await route.continue();
  });
  const fixture=fileURLToPath(new URL('./fixtures/order-video.webm',import.meta.url));
  assert.equal(await op.getByRole('combobox',{name:'Способ выдачи'}).count(),0);
  await op.getByLabel('Файл видео',{exact:false}).setInputFiles(fixture);
  await op.getByRole('button',{name:'Заменить видео',exact:true}).click();
  await op.getByText('Видео загружено и доступно клиенту.',{exact:true}).waitFor();
  const retired=await oldVideo();
  assert.equal(retired.status,404);
  assert.equal(retired.headers.get('location'),null);
  await retired.body?.cancel();
  const staffPlayer=op.locator('video[controls]');
  await staffPlayer.waitFor();
  await op.waitForFunction(()=>document.querySelector('video')?.videoWidth===64);
  assert.equal(chunkAttempts,2);
  await customer.page.goto(app.origin+'/documents');
  const customerOrder=customer.page.getByRole('link',{name:new RegExp(title)});
  await customerOrder.waitFor();
  assert.match(await customerOrder.innerText(),/Видеоразбор готов/);
  assert.equal((await read(customer.page,'/api/service-orders/'+videoOrder)).body.signatureReady,false);
  await customerOrder.click();
  await customer.page.waitForURL(u=>u.searchParams.get('document')===doc.id);
  await op.getByLabel('Выдать подписанный PDF',{exact:false}).setInputFiles({
    name:'synthetic.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF'),
  });
  await op.getByRole('link',{name:'Скачать выданный PDF'}).waitFor();
  const player=customer.page.locator('video[controls]');
  await player.waitFor();
  assert.equal(await oldLink.count(),0);
  assert.equal(new URL(await player.evaluate(node=>node.currentSrc || node.src)).pathname,mediaEndpoint);
  await player.evaluate(async node=>{node.muted=true;await node.play();});
  await customer.page.waitForFunction(()=>{
    const node=document.querySelector('video');
    return node?.videoHeight===48 && node.currentTime>0 && node.getVideoPlaybackQuality().totalVideoFrames>0;
  });
  await player.evaluate(node=>{node.pause();node.currentTime=1.3;});
  await customer.page.waitForFunction(()=>{
    const node=document.querySelector('video');return node && !node.seeking && Math.abs(node.currentTime-1.3)<0.1;
  });
  assert.equal(customer.page.url(),cabinet);
  assert.equal(customer.context.pages().length,1);
  await fits(op);
  await op.getByRole('button',{name:'К очереди'}).click();
  await op.getByText('По выбранным условиям задач нет.').waitFor();
  assert.equal(await op.getByRole('searchbox').inputValue(),'ДОГОВОР ДЛЯ ПРОВЕРКИ');
  assert.equal(await op.getByLabel('Этап исполнения').inputValue(),'signature');
  await op.getByLabel('Этап исполнения').selectOption('done');
  await op.getByRole('heading',{name:title}).waitFor();
  assert.equal((await read(op,'/api/admin/settings')).status,403);
  const delivered=await read(customer.page,'/api/service-orders/'+videoOrder);
  assert.equal(delivered.status,200);
  assert.equal(delivered.body.complete,true);
  assert.equal(delivered.body.videoFileReady,true);
  await op.setViewportSize({width:1280,height:820});
  await op.getByLabel('Этап исполнения').selectOption('offer');
  await op.getByRole('searchbox').fill('АРЕНДА МАСТЕРСКОЙ');
  await op.getByRole('button',{name:'Найти',exact:true}).click();
  await op.getByRole('heading',{name:consultationTitle}).waitFor();
  await fits(op);
  await op.getByRole('button',{name:/Открыть задачу/}).click();
  await op.getByRole('heading',{name:consultationTitle,level:1}).waitFor();
  const appointment=new Date(Date.now()+7*86400000).toISOString().slice(0,10)+'T14:30';
  await op.getByLabel('Дата и время встречи').fill(appointment);
  await op.getByLabel('Часовой пояс').selectOption('Europe/Moscow');
  await op.getByLabel('Ссылка на встречу').fill('https://meet.example.test/session');
  await op.getByRole('button',{name:'Предложить время',exact:true}).click();
  await op.getByText('Время предложено клиенту.',{exact:true}).waitFor();
  const offer=await read(customer.page,'/api/service-orders/'+consultationId);
  assert.equal(offer.body.consultationStatus,'offered');
  assert.equal(offer.body.consultationAt,new Date(appointment+':00+03:00').toISOString());
  assert.equal(offer.body.timezone,'Europe/Moscow');
  assert.equal(offer.body.meetingUrl,null);
  await customer.page.goto(app.origin+'/?document='+consultDoc.id);
  await customer.page.getByRole('button',{name:'Подтвердить время',exact:true}).click();
  await customer.page.getByRole('link',{name:'Ссылка на встречу'}).waitFor();
  await fits(op);
  await operator.context.close();

  db.prepare('INSERT INTO checkout_emails(order_id,account_id,email) VALUES(?,?,?)').bind(videoOrder,'customer',email('customer')).run();
  const support=await session('support',390);
  const sp=support.page;
  await sp.goto(app.origin+'/admin');
  await nav(sp).waitFor();
  assert.deepEqual(await nav(sp).getByRole('link').allTextContents(),['Заказы','Платежи','Пользователи']);
  await sp.getByRole('button',{name:packageName}).click();
  await sp.getByRole('region',{name:'Карточка заказа'}).getByText(videoOrder,{exact:true}).waitFor();
  const delivery=sp.getByRole('region',{name:'Доставка документов'});
  await delivery.getByText('Для этого заказа пока нет писем с документами.',{exact:true}).waitFor();
  assert.equal(await delivery.getByRole('button').count(),0);
  await fits(sp);
  await tab(sp,'Пользователи');
  await sp.getByLabel('Поиск пользователя').fill(email('customer'));
  await sp.getByRole('button',{name:'Найти',exact:true}).click();
  await sp.getByRole('button',{name:email('customer')}).click();
  await sp.getByRole('heading',{name:'Покупки клиента'}).waitFor();
  assert.equal(await sp.getByRole('region',{name:'Управление аккаунтом'}).count(),0);
  await sp.getByRole('button',{name:packageName}).waitFor();
  assert.equal((await read(sp,'/api/admin/tasks')).status,403);
  await support.context.close();

  const admin=await session('admin');
  const page=admin.page;
  await page.goto(app.origin+'/admin');
  await page.getByRole('heading',{name:'Обзор продаж'}).waitFor();
  assert.equal(await nav(page).getByRole('link').count(),10);
  await tab(page,'Хранение');
  await page.getByRole('heading',{name:'Сроки хранения',exact:true}).waitFor();
  await page.locator('[data-category="videos"]').waitFor();
  const videoDays=page.locator('input[name="videoDays"]');
  assert.equal(await videoDays.inputValue(),'90');
  await videoDays.fill('45');
  const savePolicy=page.getByRole('button',{name:'Сохранить версию',exact:true});
  assert.equal(await savePolicy.count(),0);
  await page.setViewportSize({width:360,height:800});
  const updatePolicy=async name=>{
    const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/api/admin/retention')),
      page.getByRole('button',{name,exact:true}).click()]);
    assert.equal(response.status(),200);
    return response.json();
  };
  assert.equal((await updatePolicy('Рассчитать изменения')).current.version,0);
  await fits(page);
  assert.equal((await updatePolicy('Сохранить версию')).current.version,1);
  await page.reload();
  await page.locator('[data-category="videos"]').waitFor();
  assert.equal(await videoDays.inputValue(),'45');
  await fits(page);
  await page.setViewportSize({width:1280,height:820});
  await nav(page).getByRole('link',{name:'Пакеты и команда'}).click();
  await page.getByText('PNG проверен',{exact:false}).waitFor();
  await page.getByLabel('Условия подготовки видеоразбора').fill('Синтетическое условие тестовой покупки');
  await page.getByLabel('Условия предоставления подписи').fill('Подписанный тестовый PDF');
  await page.getByLabel(packageName,{exact:true}).check();
  await page.getByRole('button',{name:'Предпросмотр'}).click();
  await page.getByRole('button',{name:'Опубликовать изменения'}).click();
  await page.getByText('Настройки опубликованы.').waitFor();
  const people=page.locator('section').filter({has:page.getByRole('heading',{name:'Сотрудники'})});
  await people.getByLabel('Email или ID аккаунта').fill(email('customer'));
  await people.getByRole('button',{name:'Найти',exact:true}).click();
  const person=people.locator('article').filter({hasText:email('customer')});
  await person.getByLabel('Поддержка',{exact:true}).click();
  await person.getByRole('checkbox',{name:'Поддержка',checked:true}).waitFor();
  assert.equal((await read(customer.page,'/api/admin/orders')).status,200);
  await person.getByLabel('Поддержка',{exact:true}).click();
  await person.getByRole('checkbox',{name:'Поддержка',checked:false}).waitFor();
  assert.equal((await read(customer.page,'/api/admin/orders')).status,403);
  const adminRole=person.getByRole('checkbox',{name:'Администратор',exact:true});
  await adminRole.click();
  const grant=page.getByRole('dialog',{name:'Назначить администратором'});
  await grant.getByRole('button',{name:'Назад'}).click();
  assert.equal(await adminRole.isChecked(),false);
  await adminRole.click();
  await grant.getByRole('button',{name:'Назначить администратором'}).click();
  await person.getByRole('checkbox',{name:'Администратор',checked:true}).waitFor();
  await adminRole.click();
  await page.getByRole('dialog',{name:'Отозвать права администратора'}).getByRole('button',{name:'Отозвать права'}).click();
  await person.getByRole('checkbox',{name:'Администратор',checked:false}).waitFor();
  await checkAccountManagement(page);
  await checkDeliveryControls(page);
  await checkPaymentConfirmation(page);
  await testVideoPurchase(page,customer.page,fileURLToPath(new URL('./fixtures/circle.webm',import.meta.url)));
  await customer.context.close();
  await tab(page,'Шаблоны и качество');
  await page.getByRole('heading',{name:'Шаблоны и качество'}).waitFor();
  const firstSection=page.locator('fieldset details').first();
  await firstSection.locator('summary').click();
  await firstSection.getByLabel('Заголовок').fill('Предмет тестового договора');
  await page.getByRole('button',{name:'Опубликовать версию'}).click();
  await page.getByText('Опубликована версия 1.').waitFor();
  await page.reload();
  await page.getByText('1. Предмет тестового договора',{exact:true}).waitFor();
  await tab(page,'Состояние систем');
  await page.getByRole('heading',{name:'Состояние систем'}).waitFor();
  const picker=page.getByRole('combobox',{name:/Система/});
  const run=page.getByRole('button',{name:'Тест',exact:true});
  const outcome=page.getByRole('table',{name:/Результаты проверки/});
  const insertions=()=>google.requests.filter(r=>r.method==='POST'&&new URL(r.url).pathname.endsWith('/events')).length;
  await page.setViewportSize({width:360,height:800});
  await picker.selectOption({label:'Google Calendar и Meet'});
  const notice=page.locator('.health-calendar-note');
  await notice.getByText(/5 минут/).waitFor();
  await fits(page);
  assert.equal(insertions(),0,'Selecting the system must not create an appointment');
  await run.click();
  for(const name of ['Авторизация Google','Занятость календаря','Создание тестовой встречи','Ссылка Google Meet',
    'Перенос встречи']){
    const row=outcome.getByRole('row').filter({has:page.getByRole('rowheader',{name,exact:true})});
    await row.getByRole('cell',{name:'Пройдено',exact:true}).waitFor();
  }
  await outcome.getByRole('row',{name:/Удаление тестовой встречи/}).getByText('Запланировано').waitFor();
  await notice.getByText(/Встреча в Бангкоке.*В Москве/).waitFor();
  await notice.getByText(/Удаление запланировано.*МСК/).waitFor();
  const times=await notice.innerText();
  assert.doesNotMatch(times,/meet\.google\.com|@example\.test/);
  assert.equal(insertions(),1);
  assert.equal(google.events.size,1);
  assert.doesNotMatch(await outcome.innerText(),/FAKE_CALENDAR|meet\.google\.com|@example\.test/);
  await fits(page);
  await picker.selectOption({label:'Весь цикл'});
  await outcome.waitFor({state:'hidden'});
  await run.click();
  for(const name of ['Создание тестового заказа','Тестовая оплата','Выдача видео','Получение видео клиентом']){
    const row=outcome.getByRole('row').filter({has:page.getByRole('rowheader',{name,exact:true})});
    await row.getByRole('cell',{name:'Пройдено',exact:true}).waitFor();
  }
  await outcome.getByText(/Пока доступна предыдущая тестовая встреча/).waitFor();
  assert.equal(await notice.innerText(),times);
  assert.equal(insertions(),1);
  assert.equal(google.events.size,1);
  await page.setViewportSize({width:390,height:820});
  await fits(page);
  await tab(page,'Журнал действий');
  const events=new Set(['Опубликованы условия пакетов','Опубликован шаблон','Назначена роль',
    'Доставка документов приостановлена','Доставка документов возобновлена']);
  const pages=page.getByRole('navigation',{name:'Страницы журнала'});
  let deleted=false;
  for(let n=1;n<=5;n++){
    await pages.getByText('Страница '+n,{exact:true}).waitFor();
    for(const text of events)if(await page.getByText(text,{exact:true}).count())events.delete(text);
    deleted ||= await page.getByRole('row').filter({hasText:'Аккаунт удалён'})
      .getByText('Основание: Удаление тестовых данных',{exact:true}).count()>0;
    await fits(page);
    const next=pages.getByRole('link',{name:'Далее'});
    if((deleted&&!events.size)||!await next.count())break;
    await next.click();
  }
  assert.deepEqual([...events],[]);
  assert.ok(deleted,'missing account deletion audit reason');
  await admin.context.close();
  assert.deepEqual(unexpected,[]);
  assert.deepEqual(errors,[]);
  console.log('Admin browser checks passed for guest, customer, operator, support and admin. Verified administrator delegation, account lifecycle, audit reasons, bank confirmation UI with a simulated response, test checkout, legacy PDF delivery, unchanged draft approval, Word/PDF access, video delivery and the full-cycle system report.');
} finally {
  try { await browser.close(); } finally { await app?.dispose(); }
}
