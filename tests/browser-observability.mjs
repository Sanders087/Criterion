import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createTestApp } from './node-app.mjs';

const moduleName = process.env.PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = await import(isAbsolute(moduleName) || moduleName.startsWith('.')
  ? pathToFileURL(resolve(moduleName)).href : moduleName);
const browser = await chromium.launch({headless:true, executablePath:process.env.BROWSER_EXECUTABLE || undefined});
const email = 'browser-observability@example.test', password = 'Synthetic-Observability-Browser-2026';
const secret = 'PRIVATE_BROWSER_FIXTURE', fragmentToken = 'a'.repeat(64);
const headerId = 'r_'+randomUUID(), bodyId = 'r_'+randomUUID();
const bankMethods = [], unexpectedEgress = [];
const bankOrigin='https://rest-api-test.tinkoff.ru';
const bankPayments=new Map();
const formVisits=[];
let issueBankLinks=false;
let app;
function signNotification(data) {
  const signedFields={...data,Password:'synthetic-password'};
  return createHash('sha256').update(Object.keys(signedFields).sort().map(key=>String(signedFields[key])).join('')).digest('hex');
}
async function checkWelcome(width,localOnly) {
  const ctx=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce',serviceWorkers:'block'});
  try {
    await ctx.route('**/*',localOnly);
    const page=await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(app.origin);
    const welcome=page.getByRole('dialog',{name:'Добро пожаловать в Критерион!'});
    await welcome.waitFor();
    const bounds=await welcome.boundingBox();
    assert.ok(bounds && bounds.x>=0 && bounds.x+bounds.width<=width+1,'welcome fits '+width);
    if (width===1440) {
      await welcome.getByRole('button',{name:'Начать с подсказками'}).click();
    } else {
      await welcome.getByRole('button',{name:'Разберусь самостоятельно'}).click();
      await page.reload();
      await page.getByRole('button',{name:'Помочь с этим шагом'}).click();
    }
    await page.getByRole('heading',{name:'Начните с нового договора'}).waitFor();
    await page.getByRole('button',{name:'Понятно',exact:true}).click();
    await page.getByRole('button',{name:'Создать договор',exact:true}).first().click();
    const choices=page.locator('[data-guide="contract-kind"]');
    await choices.waitFor();
    assert.match(await choices.locator('button').first().textContent(),/Другая договорённость/);
    assert.equal(await choices.locator('button').first().getAttribute('aria-pressed'),'true');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'onboarding fits '+width);
  } finally { await ctx.close(); }
}
try {
  app = await createTestApp({localOrigin:true,bindings:{
    CRITERION_REVIEW_MARK_BASE64:readFileSync(new URL('./fixtures/review-test.png',import.meta.url),'base64'),
    CRITERION_REVIEWER_ID:'fixture-operator',CRITERION_ORDER_OPERATORS:'fixture-operator',CRITERION_SERVICES_ENABLED:'true',
    CRITERION_SIGNATURE_TERMS:'Условия подписи',CRITERION_VIDEO_TERMS:'Условия видеоразбора',
    TBANK_ENABLED:'true', TBANK_TERMINAL_KEY:'fixtureDEMO', TBANK_PASSWORD:'synthetic-password',
    TBANK_RECEIPT_MODE:'external', TBANK_PUBLIC_URL:'https://criterion.test', TBANK_API_URL:'https://rest-api-test.tinkoff.ru/v2/',
  },fetchMock:{async dispatch(message) {
    if (message.url === bankOrigin+'/v2/Init' && message.method === 'POST') {
      bankMethods.push('Init');
      if (!issueBankLinks) throw new DOMException('Network fixture','TimeoutError');
      const {OrderId,TerminalKey,Amount}=JSON.parse(message.body);
      const PaymentId=String(9100+bankPayments.size);
      const payment={OrderId,TerminalKey,Amount,PaymentId,PaymentURL:bankOrigin+'/test-page/'+OrderId,
        Status:'NEW',Success:true,ErrorCode:'0'};
      bankPayments.set(PaymentId,payment);
      return {status:200,body:JSON.stringify(payment)};
    }
    if (message.url === bankOrigin+'/v2/GetState' && message.method === 'POST' && issueBankLinks) {
      bankMethods.push('GetState');
      const payment=bankPayments.get(JSON.parse(message.body).PaymentId);
      assert.ok(payment,'expected a known test payment');
      return {status:200,body:JSON.stringify(payment)};
    }
    if (message.url === bankOrigin+'/v2/Cancel' && message.method === 'POST' && issueBankLinks) {
      bankMethods.push('Cancel');
      const {PaymentId,TerminalKey,Amount}=JSON.parse(message.body);
      const payment=bankPayments.get(PaymentId);
      assert.ok(payment && ['NEW','FORM_SHOWED'].includes(payment.Status));
      assert.equal(TerminalKey,payment.TerminalKey);
      if(Amount!==undefined)assert.equal(Amount,payment.Amount);
      payment.Status='CANCELED';
      return {status:200,body:JSON.stringify({Success:true,ErrorCode:'0',OrderId:payment.OrderId,
        PaymentId,TerminalKey,Status:payment.Status,OriginalAmount:payment.Amount,NewAmount:0})};
    }
    unexpectedEgress.push(new URL(message.url).origin);
    throw new Error('Unexpected external request in isolated browser test.');
  }}});
  const context = await browser.newContext({serviceWorkers:'block',reducedMotion:'reduce'});
  context.setDefaultTimeout(8000);
  const localOnly=route=>{
    const request=route.request(),url=new URL(request.url());
    if (url.origin === app.origin) return route.continue();
    const payment=[...bankPayments.values()].find(p=>p.PaymentURL===url.href);
    if (payment && request.method()==='GET') {
      if (payment.Status==='NEW') payment.Status='FORM_SHOWED';
      formVisits.push(payment.OrderId);
      return route.fulfill({contentType:'text/html; charset=utf-8',body:'<h1>Тестовая форма банка</h1>'});
    }
    unexpectedEgress.push(url.origin);
    return route.abort();
  };
  await context.route('**/*',localOnly);
  for (const width of [1440,390]) await checkWelcome(width,localOnly);
  const page = await context.newPage();
  await page.goto(app.origin);
  await page.getByRole('button',{name:'Разберусь самостоятельно',exact:true}).click();
  async function checkHint(target) {
    const tip=page.getByRole('region',{name:'Подсказка к текущему шагу'});
    await page.getByRole('button',{name:'Помочь с этим шагом'}).click();
    await tip.waitFor();
    const description=await tip.locator('p[id]').getAttribute('id');
    assert.ok(description && (await target.getAttribute('aria-describedby'))?.split(' ').includes(description),
      'the hint must describe the current action');
    await tip.getByRole('button',{name:'Отключить подсказки'}).click();
  }
  const authAlert=page.locator('.auth-error[role="alert"]');
  const workspaceAlert=page.locator('.error-box[role="alert"]');
  const safeId = /^r_[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
  async function checkServerError(response,code) {
    const id=await response.headerValue('x-request-id');
    assert.match(id,safeId);
    const body=await response.json();
    assert.equal(body.code,code);
    assert.equal(body.requestId,id);
    // The child process emits this terminal event before returning the HTTP response.
    const line=app.logs().split('\n').find(entry=>entry.startsWith('{')&&
      entry.includes('"event":"http.request_failed"')&&entry.includes('"requestId":"'+id+'"'));
    assert.ok(line,'expected a server failure event for '+id);
    const event=JSON.parse(line);
    assert.equal(event.errorCode,code);
    assert.equal(event.httpStatus,response.status());
  }
  async function plainError(panel,message,{dismissible=false,scope=page}={}) {
    await panel.filter({hasText:message}).waitFor();
    assert.equal((await panel.innerText()).trim(),message);
    assert.equal(await panel.getByRole('button').count(),dismissible?1:0);
    if(dismissible) assert.ok(await panel.getByRole('button',{name:'Закрыть ошибку',exact:true}).isVisible());
    assert.equal(await panel.locator('textarea, details, code').count(),0);
    assert.equal(await scope.getByRole('button',{name:/скопировать.*(?:ошиб|поддержк)/iu}).count(),0);
    assert.equal(await scope.getByRole('textbox',{name:/данные ошибки для поддержки/iu}).count(),0);
  }
  const networkError='Не удалось получить ответ сервера. Проверьте соединение.';

  let authFailure = '503';
  const login = page.getByRole('button',{name:'Войти',exact:true});
  await page.route('**/api/auth',async route=>{
    if (route.request().method() !== 'POST' || !authFailure) return route.fallback();
    if (authFailure === 'abort') return route.abort('failed');
    if (authFailure === 'offline') return route.abort('internetdisconnected');
    if (authFailure === 'bad-json') return route.fulfill({status:200,contentType:'application/json',body:'{'});
    return route.fulfill({status:503,headers:{'Content-Type':'application/json','X-Request-ID':headerId},
      body:JSON.stringify({code:'DB_BUSY',requestId:bodyId,error:'Сервис временно недоступен.',
        stack:secret,form:{email,password},internal:'private browser fixture'})});
  });
  await page.goto(app.origin+'/auth');
  await page.getByLabel('Email',{exact:true}).fill(email);
  await page.getByPlaceholder('Ваш пароль').fill(password);
  await login.click();
  await plainError(authAlert,'Сервис временно недоступен.');
  const browserDiagnostic=page.waitForEvent('console',{
    predicate:entry=>entry.type()==='warning'&&entry.text().includes('"errorCode":"CLIENT_RESPONSE_INVALID"'),
  });
  authFailure='bad-json';await login.click();
  assert.deepEqual(JSON.parse((await browserDiagnostic).text()),{
    event:'client.error',errorCode:'CLIENT_RESPONSE_INVALID',operation:'login',
  });
  await plainError(authAlert,'Не удалось обработать ответ сервера. Обновите страницу и проверьте результат.');
  authFailure='abort';await login.click();
  await plainError(authAlert,networkError);
  await context.setOffline(true);
  try {
    assert.equal(await page.evaluate(()=>navigator.onLine),false);
    authFailure='offline';await login.click();
    await plainError(authAlert,'Нет подключения к сети. Проверьте интернет-соединение.');
  } finally { await context.setOffline(false); }
  authFailure=null;
  const denied=page.waitForResponse(r=>r.url()===app.origin+'/api/auth'&&r.request().method()==='POST');
  await login.click();const deniedResponse=await denied;assert.equal(deniedResponse.status(),401);
  await checkServerError(deniedResponse,'UNAUTHORIZED');
  await plainError(authAlert,'Неверный email или пароль.');

  await page.getByRole('tab',{name:'Регистрация',exact:true}).click();
  await page.getByLabel('Email',{exact:true}).fill(email);
  await page.getByPlaceholder('Не менее 12 символов').fill(password);
  await page.getByRole('button',{name:'Создать аккаунт',exact:true}).click();
  await page.getByRole('heading',{name:'Сохраните резервный код'}).waitFor();
  await page.getByLabel('Я сохранил код в безопасном месте').check();
  await page.getByRole('button',{name:'Перейти к документам',exact:true}).click();
  await page.waitForURL(app.origin+'/documents');
  await page.getByRole('heading',{name:'Мои документы',level:1}).waitFor();
  await page.getByRole('link',{name:'Главная',exact:true}).click();
  await page.waitForURL(app.origin+'/');

  // Both screen sizes expose the same purchase options. Additional services require
  // configured terms and an operator before customers can place those orders.
  const catalog=page.getByRole('region',{name:'Договор и нужная вам поддержка'});
  const card=catalog.locator('article');
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:900});
    await card.nth(2).waitFor();
    assert.equal(await card.count(),3);
    await card.nth(1).getByText(/Скоро · продажа ещё не открыта/).waitFor();
    const bounds=await card.evaluateAll(nodes=>nodes.map(el=>el.getBoundingClientRect().toJSON()));
    assert.ok(bounds.every(({left,right})=>left>=0 && right<=width+1),'package grid fits viewport '+width);
  }
  await page.setViewportSize({width:1440,height:900});
  async function chooseBasePackage() {
    const checkoutPanel=page.getByRole('region',{name:'Выбор пакета и оплата'});
    const choose=checkoutPanel.locator('.package-card').first().getByRole('button',{name:'Выбрать пакет'});
    assert.equal(await choose.isDisabled(),true);
    await checkHint(checkoutPanel.locator('[data-guide="confirm-conditions"]'));
    await checkoutPanel.getByRole('checkbox').check();
    assert.equal(await checkoutPanel.locator('.package-card').nth(1).getByRole('button').isDisabled(),true);
    const saved=page.waitForResponse(r=>r.url()===app.origin+'/api/payments/package' && r.request().method()==='POST');
    await choose.click();
    assert.equal((await saved).status(),200);
  }

  // Build a genuine, locked form draft on the temporary standalone server.
  async function change(path, method, data) {
    const result=await page.evaluate(async ({path,method,data})=>{
      const response=await fetch(path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
      return {status:response.status,body:await response.json()};
    },{path,method,data});
    assert.ok(result.status>=200 && result.status<300,'temporary server '+path+' returned '+result.status);
    return result.body;
  }
  await change('/api/materials','PUT',{prompt:'',template:'',sources:''});
  async function lockedDraft(title=secret) {
    const doc=await change('/api/documents','POST',{kind:'services',mode:'form',title});
    const draft=await change('/api/documents/'+doc.id,'PATCH',{action:'generate',revision:doc.revision});
    assert.equal(draft.billing.locked,true);
    return doc;
  }
  const doc=await lockedDraft(), docPath='/?document='+doc.id;
  const openFailure='Не удалось открыть договор. Попробуйте ещё раз.';
  await page.route(app.origin+'/api/documents/'+doc.id,route=>route.fulfill({status:503,
    headers:{'Content-Type':'application/json','X-Request-ID':headerId},
    body:JSON.stringify({error:openFailure,code:'DB_BUSY',requestId:bodyId,internal:secret}),
  }),{times:1});
  await page.goto(app.origin+docPath);
  await plainError(workspaceAlert,openFailure,{dismissible:true});
  // Retry from the ordinary document list; the one-off failure is gone.
  await page.getByRole('navigation').getByRole('link',{name:/Мои документы/}).click();
  await page.waitForURL(app.origin+'/documents');
  await page.getByRole('link',{name:secret,exact:true}).click();
  await workspaceAlert.waitFor({state:'hidden'});
  await chooseBasePackage();
  const pay=page.getByRole('button',{name:/199\s*₽/});
  const checkoutReply=page.waitForResponse(r=>r.url()===app.origin+'/api/payments/checkout'&&r.request().method()==='POST');
  await pay.click();
  const checkoutHttp=await checkoutReply;assert.equal(checkoutHttp.status(),502);
  const checkout=app.database().prepare('SELECT status FROM payment_orders WHERE document_id=?').bind(doc.id);
  await checkServerError(checkoutHttp,'PAYMENT_CHECK_REQUIRED');
  await plainError(workspaceAlert,'Проверьте состояние платежа перед следующей попыткой.',{dismissible:true});
  assert.equal(checkout.first().status,'INIT_OUTCOME_UNKNOWN');
  assert.deepEqual(bankMethods,['Init']);assert.equal(await pay.count(),0);
  await page.reload();
  const check=page.getByRole('button',{name:'Проверить оплату',exact:true});
  await check.waitFor();assert.equal(await pay.count(),0);
  await checkHint(check);
  await page.route('**/api/payments/status',route=>route.fulfill({status:502,
    headers:{'Content-Type':'application/json','X-Request-ID':headerId},
    body:JSON.stringify({code:'GATEWAY_CONNECT_TIMEOUT',requestId:bodyId,error:'GATEWAY_CONNECT_TIMEOUT',internal:secret})
  }),{times:1});
  await check.click();
  await plainError(workspaceAlert,'Не удалось проверить оплату. Попробуйте чуть позже.',{dismissible:true});
  await workspaceAlert.getByRole('button',{name:'Закрыть ошибку',exact:true}).click();
  await workspaceAlert.waitFor({state:'hidden'});
  assert.equal(await pay.count(),0);
  const statusResponse=page.waitForResponse(r=>r.url()===app.origin+'/api/payments/status'&&r.request().method()==='POST');
  await check.click();assert.equal((await statusResponse).status(),200);
  assert.equal(await pay.count(),0);assert.deepEqual(bankMethods,['Init']);

  // Another tab has no checkout sessionStorage marker; the persisted server state alone protects it.
  const fresh=await context.newPage();
  try {
    await fresh.goto(app.origin+docPath);
    await fresh.getByRole('button',{name:'Проверить оплату',exact:true}).waitFor();
    assert.equal(await fresh.getByRole('button',{name:/199\s*₽/}).count(),0);
  } finally { await fresh.close(); }
  assert.equal(app.database().prepare('SELECT count(*) AS n FROM payment_orders WHERE document_id=?').bind(doc.id).first().n,1);

  // A lost client request has no server row yet. Reloading the same tab must preserve
  // uncertainty until the server has had time to finish a possible in-flight checkout.
  const disconnected=await lockedDraft();
  await page.goto(app.origin+'/?document='+disconnected.id);
  await chooseBasePackage();
  await page.route('**/api/payments/checkout', route=>route.abort('failed'));
  await pay.click();await check.waitFor();
  await plainError(workspaceAlert,networkError,{dismissible:true});
  assert.equal(await pay.count(),0);
  await page.reload();await check.waitFor();assert.equal(await pay.count(),0);
  assert.deepEqual(bankMethods,['Init']);
  assert.equal(app.database().prepare('SELECT count(*) AS n FROM payment_orders WHERE document_id=?').bind(disconnected.id).first().n,0);
  await page.unroute('**/api/payments/checkout');

  // Complete the original order with a signed, synthetic notification and
  // read the purchased result from the real API, including after reload on mobile.
  const original=app.database().prepare('SELECT id FROM payment_orders WHERE document_id=?').bind(doc.id).first();
  const notification={OrderId:original.id,TerminalKey:'fixtureDEMO',Amount:19900,Status:'CONFIRMED',Success:true,ErrorCode:'0',PaymentId:'9001'};
  notification.Token=signNotification(notification);
  const delivered=await app.dispatchFetch(app.origin+'/api/payments/tbank/notification',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(notification),
  });
  assert.equal(delivered.status,200);assert.equal(await delivered.text(),'OK');
  await page.goto(app.origin+docPath);
  const order=page.getByRole('region',{name:'Ваш заказ'});
  await order.getByText('Оплачено · Все результаты получены').waitFor();
  assert.equal(await order.getByRole('link',{name:'Скачать подписанный PDF'}).count(),0);
  await page.setViewportSize({width:390,height:850});await page.reload();
  await order.getByText('Оплачено · Все результаты получены').waitFor();
  await page.setViewportSize({width:1440,height:900});

  // Open the video offer for this fixture after testing the unavailable sales state.
  app.database().prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
    .bind('fixture-operator','operator@example.test','fixture','fixture','fixture',Date.now()).run();
  app.database().prepare("UPDATE accounts SET email_verified_at=? WHERE id='fixture-operator'").bind(Date.now()).run();
  issueBankLinks=true;
  const switching=await lockedDraft('Возврат с платёжной формы');
  await page.goto(app.origin+'/?document='+switching.id);
  const switchPanel=page.getByRole('region',{name:'Выбор пакета и оплата'});
  const bankHeading=page.getByRole('heading',{name:'Тестовая форма банка'});
  async function selectOffer(name) {
    await switchPanel.getByRole('article').filter({has:page.getByRole('heading',{name,exact:true})})
      .getByRole('button',{name:'Выбрать пакет',exact:true}).click();
  }
  await switchPanel.getByRole('checkbox').check();
  await selectOffer('Договор с видеоразбором');
  await switchPanel.getByRole('button',{name:/Оплатить.*999/}).click();
  await bankHeading.waitFor();
  assert.equal(bankPayments.size,1);
  const [old]=bankPayments.values();
  assert.equal(old.Amount,99900);
  async function cancelFromPanel(name,payment) {
    assert.equal(payment.Status,'FORM_SHOWED');
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url()===app.origin+'/api/payments/cancel'&&r.request().method()==='POST'),
      switchPanel.getByRole('button',{name,exact:true}).click(),
    ]);
    assert.equal(response.status(),200);
    const command=response.request().postDataJSON();
    assert.equal(command.documentId,switching.id);
    assert.equal(command.orderId,payment.OrderId);
    assert.equal(payment.Status,'CANCELED');
    const row=app.database().prepare('SELECT status,active_document FROM payment_orders WHERE id=?').bind(payment.OrderId).first();
    assert.deepEqual({...row},{status:'CANCELED',active_document:null});
  }
  await page.goBack();
  await cancelFromPanel('Сменить пакет',old);
  assert.equal(bankPayments.size,1,'changing package alone cannot issue a new payment');
  await switchPanel.locator('[data-guide="packages"]').waitFor();
  await checkHint(switchPanel.locator('[data-guide="packages"]'));
  await selectOffer('Договор');
  const replacement=switchPanel.getByRole('button',{name:/^Оплатить\s+199\s*₽/});
  await replacement.waitFor();
  assert.ok(await replacement.isEnabled());
  await page.reload();
  await replacement.waitFor();
  assert.equal(await switchPanel.locator('a[href="'+old.PaymentURL+'"]').count(),0);
  assert.equal(bankPayments.size,1);
  await replacement.click();
  await bankHeading.waitFor();
  const payments=[...bankPayments.values()];
  assert.equal(payments.length,2);
  assert.equal(payments[1].Amount,19900);
  assert.notEqual(payments[1].OrderId,old.OrderId);
  assert.deepEqual(formVisits,[old.OrderId,payments[1].OrderId]);

  // Explicit cancellation also releases the draft for deletion without a third checkout.
  await page.setViewportSize({width:390,height:850});
  await page.goBack();
  await switchPanel.getByRole('button',{name:'Отменить оплату',exact:true}).waitFor();
  await page.getByRole('button',{name:'Удалить документ',exact:true}).click();
  const blockedDelete=page.getByRole('dialog',{name:'Удаление черновика'});
  await blockedDelete.getByRole('button',{name:'Отменить оплату',exact:true}).waitFor();
  assert.equal(await blockedDelete.getByRole('button',{name:'Удалить',exact:true}).count(),0);
  await blockedDelete.getByRole('button',{name:'Вернуться'}).click();
  assert.equal(bankMethods.filter(method=>method==='Cancel').length,1);
  await cancelFromPanel('Отменить оплату',payments[1]);
  await switchPanel.getByRole('button',{name:'Отменить оплату',exact:true}).waitFor({state:'hidden'});
  await page.getByRole('button',{name:'Удалить документ',exact:true}).click();
  await page.getByRole('dialog',{name:'Удалить документ'}).getByRole('button',{name:'Удалить',exact:true}).click();
  await page.waitForURL(app.origin+'/documents');
  assert.equal(app.database().prepare('SELECT count(*) AS n FROM documents WHERE id=?').bind(switching.id).first().n,0);
  assert.equal(bankMethods.filter(method=>method==='Cancel').length,2);
  assert.equal(bankPayments.size,2);
  await page.setViewportSize({width:1440,height:900});

  // The error boundary is reached by an unexpected render shape in the test browser only.
  await page.route('**/api/workspace', route=>route.fulfill({json:{user:{name:'Test',email},ai:false,
    documents:[{id:'fixture',title:{private:secret},kind:'services',stage:'review',updatedAt:'2026-11-26T12:00:00Z'}],materials:{}}}));
  await page.goto(app.origin+'/documents');
  await page.getByRole('heading',{name:'Не удалось отобразить страницу'}).waitFor();
  const renderError='В интерфейсе произошла ошибка. Обновите страницу.';
  await plainError(page.getByRole('alert').filter({hasText:renderError}),renderError);
  await page.unroute('**/api/workspace');
  await page.getByRole('button',{name:'Попробовать снова'}).click();
  await page.getByRole('heading',{name:'Мои документы'}).waitFor();

  // A real auth link form shows only the recovery instructions.
  await page.goto(app.origin+'/auth#action=reset&token='+fragmentToken);
  const reset=page.getByRole('button',{name:'Сохранить новый пароль'});
  await reset.waitFor();
  await page.getByPlaceholder('Не менее 12 символов').fill(password);
  const failure=page.waitForResponse(r=>r.url()===app.origin+'/api/auth/email'&&r.request().method()==='POST');
  await reset.click();const resetResponse=await failure;
  assert.equal(resetResponse.status(),400);
  await checkServerError(resetResponse,'BAD_REQUEST');
  await plainError(authAlert,'Ссылка истекла или уже использована. Запросите новую.');
  await page.goto(app.origin+'/auth?logout=1');
  const logoutResponse=page.waitForResponse(r=>r.url()===app.origin+'/api/auth'&&r.request().method()==='POST');
  await page.getByRole('button',{name:'Выйти',exact:true}).click();
  assert.equal((await logoutResponse).status(),200,'logout should submit only its own fields');
  await page.waitForURL(app.origin+'/');
  await page.goto(app.origin+'/auth');
  await page.getByLabel('Email',{exact:true}).fill(email);
  await page.getByPlaceholder('Ваш пароль').fill(password);
  await login.click();
  await page.waitForURL(app.origin+'/documents');
  await page.getByRole('heading',{name:'Мои документы',level:1}).waitFor();

  // Embedded registration must retain the one-time code across an unsuccessful workspace refresh.
  const embedded=await browser.newPage({serviceWorkers:'block',viewport:{width:1440,height:900},reducedMotion:'reduce'});
  embedded.setDefaultTimeout(8000);
  try {
    await embedded.route('**/*',localOnly);
    await embedded.goto(app.origin+'/');
    await embedded.getByRole('button',{name:'Разберусь самостоятельно',exact:true}).click();
    await embedded.getByRole('button',{name:'Вход / Регистрация',exact:true}).first().click();
    const dialog=embedded.getByRole('dialog',{name:'Вход и регистрация'});
    await dialog.getByRole('tab',{name:'Регистрация',exact:true}).click();
    await dialog.getByLabel('Email',{exact:true}).fill('modal-'+email);
    await dialog.getByPlaceholder('Не менее 12 символов').fill(password);
    await dialog.getByRole('button',{name:'Создать аккаунт',exact:true}).click();
    await dialog.getByRole('heading',{name:'Сохраните резервный код'}).waitFor();
    const recovery=await dialog.locator('code.recovery-code').textContent();
    assert.ok(/^[a-f0-9]{64}$/.test(recovery));
    await dialog.getByLabel('Я сохранил код в безопасном месте').check();
    const again=dialog.getByRole('button',{name:'Перейти к документам',exact:true});
    await embedded.route('**/api/workspace',route=>route.fulfill({status:503,
      headers:{'Content-Type':'application/json','X-Request-ID':headerId},body:JSON.stringify({code:'DB_BUSY'})}),{times:1});
    await again.click();
    const alert=dialog.locator('.auth-error[role="alert"]');
    await plainError(alert,'Сервер не смог выполнить запрос. Попробуйте позже.',{scope:dialog});
    assert.equal(await dialog.locator('code.recovery-code').textContent(),recovery);
    await again.click();
    await dialog.waitFor({state:'hidden'});
    await embedded.waitForURL(app.origin+'/documents');
    await embedded.getByRole('heading',{name:'Мои документы',level:1}).waitFor();
    await embedded.getByRole('heading',{name:'У вас пока нет договоров'}).waitFor();

    // Signing in through the same dialog should open the returning customer's own library.
    await embedded.goto(app.origin+'/auth?logout=1');
    await embedded.getByRole('button',{name:'Выйти',exact:true}).click();
    await embedded.waitForURL(app.origin+'/');
    await embedded.getByRole('button',{name:'Вход / Регистрация',exact:true}).first().click();
    await dialog.getByLabel('Email',{exact:true}).fill(email);
    await dialog.getByPlaceholder('Ваш пароль').fill(password);
    await dialog.getByRole('button',{name:'Войти',exact:true}).click();
    await embedded.waitForURL(app.origin+'/documents');
    await embedded.getByRole('heading',{name:'Мои документы',level:1}).waitFor();
    await embedded.getByRole('link',{name:secret,exact:true}).first().waitFor();
    assert.equal(await embedded.getByRole('link',{name:secret,exact:true}).count(),2);
  } finally { await embedded.close(); }
  assert.deepEqual(unexpectedEgress,[]);
  console.log('Browser checks passed for onboarding at desktop and mobile widths, package change after bank return, cancellation and draft deletion, payment recovery and status hints, plain errors and diagnostic correlation, authentication and React error recovery. All data and providers were synthetic.');
} finally {
  try { await browser.close(); } finally { await app?.dispose(); }
}
