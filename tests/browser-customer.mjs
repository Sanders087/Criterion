import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {mkdir,readFile} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {createTestApp} from './node-app.mjs';
import {customerProvider} from './customer-provider.mjs';
import {fulfill} from './customer-fulfillment.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(resolve(moduleName)).href:moduleName);
const origin='https://criterion.test',bank='https://securepay.tinkoff.ru';
const button=(page,name)=>page.getByRole('button',{name,exact:typeof name==='string'});
const plans=[
  {packageId:'contract',amount:19900,width:320,height:640},
  {packageId:'video',amount:99900,width:360,height:740},
  {packageId:'consultation',amount:399900,width:390,height:844},
];
const override=Number(process.env.CUSTOMER_MOBILE_WIDTH||0);
if(override!==0){
  assert.ok(Number.isInteger(override)&&override>=320&&override<=1024,'CUSTOMER_MOBILE_WIDTH must be 320…1024');
  for(const plan of plans)Object.assign(plan,{width:override,height:Math.min(1024,override*2)});
}
async function eventually(fn,label){
  for(let i=0;i<120;i++){
    const result=fn();
    if(result)return result;
    await delay(80);
  }
  assert.fail(label);
}
function seedReviewer(db,{reviewer,reviewerEmail}){
  const token=randomBytes(32).toString('hex'),now=Date.now();
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(reviewer,reviewerEmail,'fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),reviewer,now+600000).run();
  return token;
}
async function errorShown(page){
  const error=page.locator('.error-box[role=alert], .auth-error[role=alert]').first();
  await error.waitFor();
  if(await error.evaluate(e=>e.classList.contains('error-box'))){
    await page.waitForFunction(()=>{
      const el=document.querySelector('.error-box[role=alert]');
      if(!el)return false;
      const r=el.getBoundingClientRect();
      return r.top>=-1&&r.bottom<=innerHeight+1&&el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
    },undefined,{timeout:2200}).catch(async cause=>{
      console.error('Error position',await error.evaluate(e=>{
        const r=e.getBoundingClientRect();
        return [r.left,r.top,r.bottom,innerHeight,document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.className];
      }));
      if(process.env.CUSTOMER_SCREENSHOTS)await page.screenshot({path:resolve(process.env.CUSTOMER_SCREENSHOTS,'failed-alert.png')});
      throw cause;
    });
  }
  const msg=await error.innerText();
  assert.match(msg,/[а-яё]/i);
  assert.doesNotMatch(msg,/r_[\da-f-]{36}|Код ошибки|Идентификатор запроса|SQLITE|TEST_FAILURE|TypeError|at Object\./i);
  return error;
}

async function journey(browser,plan){
  const {packageId,width,height,amount}=plan;
  const provider=customerProvider(origin);
  const app=await createTestApp({bindings:provider.bindings,fetchMock:provider});
  const db=app.database();
  let token;
  const contexts=[],unexpected=[],faults=new Set();
  const email='client-'+packageId+'@example.test', title='Обслуживание офиса '+packageId;
  let stage='start',customer;
  async function checkLayout(page,label){
    stage=label;
    const clipped=await page.evaluate(()=>{
      const out=[];
      if(document.documentElement.scrollWidth>innerWidth+1)out.push('page');
      for(const el of document.querySelectorAll('[role=dialog],.modal-kind-grid,.steps,.order-confirmation,.package-card,.chat-input,.receipt-address')){
        const box=el.getBoundingClientRect();
        if(box.width&&(box.left< -1||box.right>innerWidth+1||el.scrollWidth>el.clientWidth+1))
          out.push([el.className,el.scrollWidth,el.clientWidth]);
      }
      const badge=document.querySelector('.workspace-account-id');
      if(badge){
        const id=badge.getBoundingClientRect();
        const chat=document.querySelector('#order-chat');
        if(id.left< -1||id.right>innerWidth+1||!badge.querySelector('span')?.textContent)
          out.push('account ID clipped or missing');
        if(chat&&id.top<chat.getBoundingClientRect().bottom-1)out.push('account ID overlaps chat');
      }
      return out;
    });
    if(process.env.CUSTOMER_SCREENSHOTS){
      const dir=resolve(process.env.CUSTOMER_SCREENSHOTS,packageId);
      await mkdir(dir,{recursive:true});
      await page.screenshot({path:resolve(dir,label.replace(/[^\p{L}\d-]/gu,'-')+'.png')});
    }
    assert.deepEqual(clipped,[],packageId+' / '+label+' / '+JSON.stringify(clipped));
  }
  async function session(operator=false){
    const viewport=operator&&!override?{width:375,height:812}:{width,height};
    const context=await browser.newContext({viewport,hasTouch:true,isMobile:true,deviceScaleFactor:1,
      locale:'ru-RU',timezoneId:operator?'Asia/Bangkok':'Europe/Moscow',serviceWorkers:'block',reducedMotion:'reduce'});
    contexts.push(context);
    context.setDefaultTimeout(21000);
    if(operator)await context.addCookies([{name:'__Host-criterion_session',value:token,url:origin,secure:true,httpOnly:true,sameSite:'Lax'}]);
    await context.route('**/*',async route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin===bank&&provider.bank.has(u.pathname.slice(1)))
        return route.fulfill({contentType:'text/html',body:'<p>Offline bank fixture</p>'});
      if(u.origin!==origin){unexpected.push(u.origin);return route.abort()}
      if(req.method()==='POST'&&u.pathname==='/api/documents'&&faults.delete('create'))return route.abort('failed');
      if(req.method()==='POST'&&u.pathname==='/api/payments/checkout'&&faults.delete('rejected'))
        return route.fulfill({status:422,json:{error:'Проверьте адрес для отправки договора.',code:'TEST_FAILURE'}});
      if(req.method()==='PATCH'&&u.pathname.startsWith('/api/documents/')){
        const action=req.postDataJSON().action;
        if(faults.delete(action)){
          if(action==='message')return route.abort('failed');
          return route.fulfill({status:503,json:{error:'Временно недоступно. Повторите попытку.',code:'TEST_FAILURE'}});
        }
      }
      const response=await route.fetch({url:app.origin+u.pathname+u.search,maxRedirects:0,
        headers:{...await req.allHeaders(),'sec-fetch-site':'same-origin'}});
      try{
        if(u.pathname==='/api/payments/checkout'&&faults.delete('lostCheckout')){
          assert.equal(response.status(),200);
          return route.abort('failed');
        }
        await route.fulfill({response});
      }finally{await response.dispose()}
    });
    const page=await context.newPage();
    page.on('pageerror',e=>unexpected.push('pageerror: '+e.name));
    return page;
  }
  async function signIn(){
    stage='passwordless login';
    const page=await session();
    await page.goto(origin+'/auth');
    await button(page,'Войти без пароля').tap();
    await page.locator('.auth-link-panel input[type=email]').fill(email);
    await button(page,'Отправить ссылку').tap();
    const msg=await eventually(()=>provider.mail.find(m=>m.to.includes(email)&&m.text?.includes('/auth#action=login&token=')),'login link');
    const fragment=msg.text.match(/\/auth#action=login&token=[0-9a-f]{64}/)?.[0];
    assert.ok(fragment);
    await page.goto(origin+fragment);
    await button(page,'Войти по ссылке').tap();
    await page.waitForURL(/\/documents/);
    await button(page,'Разберусь самостоятельно').tap();
    assert.ok(!page.url().includes('token='));
    await page.locator('.workspace-account-id span').waitFor();
    await checkLayout(page,'cabinet');
    await page.getByText(title,{exact:true}).first().tap();
    await page.waitForURL(/document=/);
    const replay=await session();
    await replay.goto(origin+fragment);
    await button(replay,'Войти по ссылке').tap();
    await errorShown(replay);
    assert.ok(!replay.url().includes('token='));
    await replay.close();
    return page;
  }
  try{
    token=seedReviewer(db,provider);
    customer=await session();
    await customer.goto(origin+'/');
    await button(customer,'Разберусь самостоятельно').tap();
    await checkLayout(customer,'home');
    await button(customer,'Создать договор').tap();
    const modal=customer.getByRole('dialog',{name:'Новый договор'});
    await modal.getByText('Оказание услуг',{exact:true}).tap();
    await checkLayout(customer,'new-contract');
    await modal.getByPlaceholder('Например, дизайн сайта для «Севера»').fill(title);
    await button(modal,/^Интервью/).tap();
    if(packageId==='contract'){
      faults.add('create');
      await button(modal,'Начать интервью').tap();
      await errorShown(customer);
      assert.equal(await modal.getByRole('alert').count(),1);
      assert.equal(await modal.getByRole('textbox').inputValue(),title);
      await checkLayout(customer,'creation-offline');
    }
    await button(modal,'Начать интервью').tap();
    await customer.waitForURL(/document=/);
    const documentId=new URL(customer.url()).searchParams.get('document');
    const doc=()=>db.prepare('SELECT * FROM documents WHERE id=?').bind(documentId).first();
    assert.match(doc().owner,/^guest:/);
    const input=customer.getByLabel('Сообщение Criterion'), send=button(customer,'Отправить сообщение');
    await input.fill(provider.message);
    await customer.setViewportSize({width,height:420});
    await customer.waitForFunction(()=>{
      const form=document.querySelector('.chat-input'),send=form?.querySelector('button');
      if(!send)return false;
      const r=form.getBoundingClientRect(),b=send.getBoundingClientRect();
      return r.top>=-1&&r.bottom<=innerHeight+1&&send.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2));
    },undefined,{timeout:3500});
    await checkLayout(customer,'interview');
    if(packageId==='contract'){
      faults.add('message');
      await send.tap();
      await errorShown(customer);
      assert.equal(await input.inputValue(),provider.message);
      assert.deepEqual(provider.aiCalls,[]);
      await checkLayout(customer,'interrupted-message');
    }
    await send.tap();
    await customer.getByText(provider.reply,{exact:true}).waitFor();
    await customer.setViewportSize({width,height});
    assert.equal(await input.inputValue(),'');
    const generate=button(customer,'Перейти к черновику');
    if(packageId==='video'){
      faults.add('generate');
      await generate.tap();
      await errorShown(customer);
      assert.equal(doc().stage,'ready');
      await checkLayout(customer,'generation-503');
    }
    await generate.tap();
    const paper=customer.locator('.draft-preview');
    await paper.getByText(provider.marker,{exact:false}).waitFor();
    assert.deepEqual(provider.aiCalls,['interview','generate','audit']);
    assert.equal(await paper.locator('section').count(),9);
    assert.equal(await paper.evaluate(el=>getComputedStyle(el).userSelect),'none');
    await customer.emulateMedia({media:'print'});
    assert.equal(await paper.isVisible(),false);
    await customer.emulateMedia({media:'screen'});
    await checkLayout(customer,'preview');
    await customer.locator('.terms-confirm input').check();
    const address=customer.getByLabel('На какой адрес отправить готовый договор?');
    const choose=async i=>{
      await customer.locator('.package-card').nth(i).getByRole('button').tap();
      await address.waitFor();
    };
    const i=plans.indexOf(plan);
    await choose((i+1)%plans.length);
    await address.fill(email);
    await button(customer,'Сменить пакет').tap();
    await choose(i);
    assert.equal(await address.inputValue(),email);
    assert.equal(doc().selected_package,packageId);
    assert.equal(await customer.locator('input[type=password]').count(),0);
    const pay=button(customer,/^Оплатить /);
    await address.fill('invalid');
    await pay.tap();
    assert.ok(await address.evaluate(e=>!e.validity.valid));
    assert.equal(provider.bank.size,0);
    // A native maxLength cut at 64 would silently turn this into another valid address.
    const long='c'.repeat(51)+'@example.test.site';
    await address.fill('');
    await customer.keyboard.insertText(long);
    await customer.locator('.order-confirmation [role=alert]').filter({hasText:'64'}).waitFor();
    assert.equal(await address.inputValue(),long);
    assert.ok(await pay.isDisabled());
    await address.press('Enter');
    assert.equal(provider.bank.size,0);
    await address.fill(email);
    await customer.setViewportSize({width,height:390});
    await customer.waitForFunction(()=>{
      const r=document.querySelector('[name=receiptEmail]').getBoundingClientRect();
      return r.top>=-1&&r.bottom<=innerHeight+1;
    },undefined,{timeout:3500});
    await checkLayout(customer,'address');
    await customer.setViewportSize({width,height});
    await checkLayout(customer,'checkout');
    const changeAfterBank=packageId==='contract';
    const attempts=changeAfterBank?2:1;
    if(changeAfterBank){
      // Start on video, go back from the bank, then buy just the contract.
      // A guest has no profile email to restore after a full page reload.
      await button(customer,'Сменить пакет').tap();
      await choose(1);
      await pay.tap();
      await customer.waitForURL(bank+'/**');
      const oldId=new URL(customer.url()).pathname.slice(1);
      assert.equal(provider.inits.get(oldId).Amount,99900);
      await customer.goBack();
      await button(customer,'Отменить оплату').waitFor();
      await checkLayout(customer,'open-payment');
      await button(customer,'Сменить пакет').tap();
      await choose(i);
      assert.equal(provider.bank.get(oldId).Status,'CANCELED');
      assert.equal(provider.bank.size,1);
      assert.equal(await address.inputValue(),email);
      assert.match(await pay.innerText(),/199\s*₽/);
      assert.ok(await pay.isEnabled());
      await checkLayout(customer,'changed-package');
    }
    if(packageId==='video'){
      faults.add('rejected');
      await pay.tap();
      await errorShown(customer);
      assert.equal(await address.inputValue(),email);
      assert.equal(provider.bank.size,0);
      assert.ok(await pay.isEnabled());
      await checkLayout(customer,'checkout-422');
    }
    if(packageId==='consultation')faults.add('lostCheckout');
    await pay.tap();
    if(packageId==='consultation'){
      await errorShown(customer);
      assert.equal(provider.bank.size,1);
      await checkLayout(customer,'lost-checkout-response');
      await button(customer,'Проверить оплату').tap();
      await button(customer,/^Оплатить /).tap();
    }
    await customer.waitForURL(bank+'/**');
    const orderId=new URL(customer.url()).pathname.slice(1);
    assert.equal(provider.bank.size,attempts);
    const init=provider.inits.get(orderId);
    assert.equal(init.Amount,amount);
    assert.equal(init.Receipt.Email,email);
    assert.equal(provider.mail.filter(m=>m.attachments?.length).length,0);
    stage='bank notification';
    await provider.confirm(app,orderId);
    await provider.notify(app,orderId,'NEW');
    await provider.confirm(app,orderId);
    assert.deepEqual({...db.prepare("SELECT status,json_extract(package_snapshot,'$.id') package_id FROM payment_orders WHERE document_id=? AND id=?").bind(documentId,orderId).first()},
      {status:'CONFIRMED',package_id:packageId});
    const receipt=await eventually(()=>provider.mail.find(m=>m.key==='criterion-word-'+orderId),'Word delivery');
    assert.deepEqual(receipt.to,[email]);
    const word=Buffer.from(receipt.attachments[0].content,'base64');
    assert.ok(word.includes(Buffer.from(provider.marker)));
    assert.ok(!word.includes(Buffer.from('CRITERION_PII_')));
    assert.ok(!word.includes(Buffer.from('word/media/')));
    await customer.goto(init.SuccessURL);
    await button(customer,'Word').waitFor();
    await checkLayout(customer,'paid');
    const [download]=await Promise.all([customer.waitForEvent('download'),button(customer,'Word').tap()]);
    assert.ok((await readFile(await download.path())).equals(word),'Word and delivered file must match');
    await download.delete();
    if(packageId==='consultation'){
      await customer.close();
      customer=await signIn();
      assert.equal(new URL(customer.url()).searchParams.get('document'),documentId);
    }
    if(packageId==='contract'){
      assert.equal(await customer.getByRole('region',{name:'Чат заказа'}).count(),0);
      assert.equal(await customer.getByRole('region',{name:'Проверка договора'}).count(),0);
      assert.ok(await customer.locator('.contract-paper').evaluate(el=>{
        const text=el.querySelector('.contract-section .section-preview');
        const range=document.createRange(),selection=getSelection();
        range.selectNodeContents(text);
        selection.removeAllRanges();
        selection.addRange(range);
        const selectable=getComputedStyle(text).userSelect!=='none'&&selection.toString().length>0;
        selection.removeAllRanges();
        return selectable;
      }));
      await customer.locator('#revision-text').fill(provider.instruction);
      await customer.locator('.revision-input button').tap();
      const dialog=customer.getByRole('dialog',{name:'Предпросмотр правок'});
      await button(dialog,'Принять').tap();
      await checkLayout(customer,'revision');
      await dialog.locator('.revision-apply').tap();
      await dialog.waitFor({state:'hidden'});
      assert.match(JSON.parse(doc().body).sections.find(s=>s.id==='price').content,/14 000/);
      assert.match(await customer.locator('.ai-allowance').innerText(),/1 из 2/);
      await customer.reload();
      await customer.locator('#revision-text').waitFor();
      assert.match(await customer.locator('.ai-allowance').innerText(),/1 из 2/);
      const review=button(customer,'Проверить с ИИ');
      await review.tap();
      await customer.locator('.ai-allowance').filter({hasText:'0 из 2'}).waitFor();
      assert.equal(provider.aiCalls.at(-1),'review');
      assert.ok(await review.isDisabled());
      assert.ok(await customer.locator('.revision-input button').isDisabled());
    }else{
      const operator=await session(true);
      await fulfill({customer,operator,app,origin,documentId,orderId,packageId,mail:provider.mail,google:provider.google,checkLayout});
    }
    assert.equal(provider.mail.filter(m=>m.key==='criterion-word-'+orderId).length,1);
    assert.equal(db.prepare('SELECT count(*) n FROM payment_orders WHERE document_id=?').bind(documentId).first().n,attempts);
    assert.equal(db.prepare("SELECT count(*) n FROM payment_orders WHERE document_id=? AND status='CONFIRMED'").bind(documentId).first().n,1);
    assert.equal(faults.size,0);
    assert.deepEqual(unexpected,[]);
    console.log(packageId+' passed at '+width+'px');
  }catch(e){
    console.error('Failed customer step',packageId,stage,unexpected);
    throw e;
  }finally{
    try{
      await Promise.all(contexts.map(c=>c.unrouteAll({behavior:'wait'})));
      await Promise.all(contexts.map(c=>c.close()));
    }finally{await app.dispose()}
  }
}

const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
try{
  const results=await Promise.allSettled(plans.map(plan=>journey(browser,plan)));
  for(const result of results)if(result.status==='rejected'){console.error(result.reason);process.exitCode=1;}
}finally{await browser.close()}
