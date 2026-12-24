import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {buffer as collect} from 'node:stream/consumers';
import {pathToFileURL} from 'node:url';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)||moduleName.startsWith('.')?pathToFileURL(resolve(moduleName)).href:moduleName);
const owner='client',reviewer='andrey';
const first='Согласован срок поставки в пять рабочих дней.';
const latest='Партия товара будет доставлена в течение двух недель.';
const errors=[],unexpected=[];
const app=await createTestApp({localOrigin:true,
  bindings:{
    CRITERION_REVIEWER_ID:reviewer,CRITERION_ORDER_OPERATORS:reviewer,
    CRITERION_REVIEW_MARK_BASE64:await readFile(new URL('./fixtures/review-test.png',import.meta.url),'base64'),
  },
  fetchMock:{async dispatch({url}){unexpected.push(new URL(url).origin);throw new Error('No external providers in browser tests');}},
});
const origin=app.origin;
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
    doc.sections=[{id:'term',title:'Срок поставки',content:text},
      {id:'payment',title:'Оплата',content:'Оплата производится до поставки.'}];
    doc.versions.push(snapshot(doc,label));
  }
  const id=randomUUID(),dueAt=Date.now()+(packageId==='video'?4*3600000:-3600000),paidAt=dueAt-172800000;
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'paid',?)`).bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,packageId).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?)`).bind(id,doc.id,owner,doc.id,pack.amount,paidAt,paidAt,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Тестовый заказ']})).run();
  db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)').bind(id,paidAt,dueAt).run();
  return {id,doc,dueAt};
}

// Each actor uses an isolated cookie jar. Chromium downloads must use the real loopback server.
// Exercise both sides of the international date line. At least one customer
// session always starts on a different day from the server.
const clientZone=width=>width===390?'Pacific/Kiritimati':'Pacific/Pago_Pago';
async function session(actor,width,attempts){
  const timezoneId=actor===owner?clientZone(width):'Asia/Bangkok';
  const context=await browser.newContext({timezoneId,viewport:{width,height:844},serviceWorkers:'block',reducedMotion:'reduce'});
  context.setDefaultTimeout(12000);
  await context.addCookies([{name:'__Host-criterion_session',value:cookies.get(actor),url:origin.replace('http:', 'https:'),httpOnly:true,secure:true}]);
  await context.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==origin){
      unexpected.push(url.origin);
      return route.abort();
    }
    if(!attempts || req.method()!=='POST' || !url.pathname.endsWith('/messages'))return route.continue();
    const response=await route.fetch({url:app.origin+url.pathname+url.search,maxRedirects:0,
      headers:{...(await req.allHeaders()),'sec-fetch-site':'same-origin'}});
    try{
      if(attempts&&req.method()==='POST'&&url.pathname.endsWith('/messages')){
        attempts.push({status:response.status(),body:req.postDataJSON()});
        // Lose only the acknowledgement, after the real local handler has saved the message.
        if(attempts.length===1&&response.ok())return await route.abort('connectionreset');
      }
      await route.fulfill({response});
    }finally{await response.dispose();}
  });
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  return page;
}

const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const review=page=>page.getByRole('region',{name:'Проверка договора',exact:true});
const chat=page=>page.getByRole('region',{name:'Чат заказа',exact:true});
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

async function conversation(client,operator,id,attempts){
  const customer=chat(client),staff=chat(operator);
  const input=customer.getByRole('textbox',{name:'Сообщение',exact:true});
  const response=staff.getByRole('textbox',{name:'Сообщение',exact:true});
  const question='Проверьте срок передачи товара в первой редакции.';
  const answer='Проверяю согласованный срок в первой редакции.';
  const caption='Посмотрите приложенные пояснения.';
  const file={name:attempts?'notes.pdf':'Пояснения к договору.pdf',mimeType:'application/pdf',
    buffer:Buffer.from('%PDF-1.7\n%Synthetic chat file\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n')};
  await Promise.all([input.waitFor(),response.waitFor()]);
  assert.equal(await customer.locator('input[type=file]').count(),0);
  assert.equal(await staff.getByLabel('Прикрепить файл',{exact:true}).count(),1);
  await client.bringToFront();
  await input.fill(question);
  if(attempts){
    // Approximate a mobile keyboard by reducing the available visual height while typing.
    await client.setViewportSize({width:390,height:420});
    await client.waitForFunction(()=>{
      const field=document.querySelector('#order-chat textarea');
      if(!field||field!==document.activeElement)return false;
      const box=field.form.getBoundingClientRect();
      return box.top>=-1 && box.bottom<=window.innerHeight+1;
    });
    await fits(client);
    await client.setViewportSize({width:390,height:844});
    assert.equal(await input.inputValue(),question);
  }
  const post=button(customer,'Отправить сообщение');
  await post.click();
  if(attempts){
    const retry=button(customer,'Повторить отправку');
    await retry.waitFor();
    assert.equal(await input.inputValue(),question);
    await retry.click();
  }
  await customer.locator('[data-mine=true]').getByText(question,{exact:true}).waitFor();
  await post.waitFor();
  assert.equal(await input.inputValue(),'');
  if(attempts){
    assert.deepEqual(attempts.map(entry=>entry.status),[200,200]);
    assert.deepEqual(attempts[1].body,attempts[0].body);
    assert.equal(attempts[0].body.text,question);
  }
  await operator.bringToFront();
  const incoming=staff.locator('[data-mine=false]').getByText(question,{exact:true});
  await incoming.waitFor();
  assert.equal(await incoming.count(),1);
  await response.fill(answer);
  await button(staff,'Отправить сообщение').click();
  await staff.locator('[data-mine=true]').getByText(answer,{exact:true}).waitFor();
  await staff.getByLabel('Прикрепить файл',{exact:true}).setInputFiles(file);
  await button(staff,'Убрать файл').waitFor();
  await response.fill(caption);
  await fits(operator);
  await button(staff,'Отправить сообщение').click();
  await staff.locator('[data-mine=true]').getByText(caption,{exact:true}).waitFor();
  await client.bringToFront();
  const replies=customer.locator('[data-mine=false]');
  await replies.getByText(answer,{exact:true}).waitFor();
  await replies.getByText(caption,{exact:true}).waitFor();
  const link=replies.getByRole('link',{name:/\.pdf/i});
  const href=await link.getAttribute('href');
  assert.ok(href.startsWith('/api/service-orders/'+id+'/attachments/'));
  const [download]=await Promise.all([client.waitForEvent('download'),link.click()]);
  assert.equal(download.suggestedFilename(),file.name);
  assert.deepEqual(await collect(await download.createReadStream()),file.buffer);
  await download.delete();
  assert.equal(await customer.getByText(question,{exact:true}).count(),1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM order_messages WHERE order_id=? AND author='customer'").bind(id).first().n,1);
  assert.equal(db.prepare('SELECT signature_file IS NULL AS unsigned FROM payment_orders WHERE id=?').bind(id).first().unsigned,1);
  await fits(client);
}


const editor=page=>page.getByRole('dialog',{name:'Редактор договора',exact:true});
const editControl=page=>button(review(page),'Открыть редактор');
const textField=dialog=>dialog.getByRole('textbox',{name:'Текст раздела',exact:true});

async function openEditor(page){
  await editControl(page).click();
  const dialog=editor(page);
  await textField(dialog).waitFor();
  return dialog;
}

async function saveDraft(page,id,expectedStatus){
  const [response]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/api/service-orders/'+id+'/editor'&&r.request().method()==='PATCH'),
    button(editor(page),'Сохранить правки').click(),
  ]);
  assert.equal(response.status(),expectedStatus);
  return response.request().postDataJSON();
}

async function approveDraft(page,id,doc,width,expected,number,revision){
  const dialog=editor(page),preview=dialog.getByRole('region',{name:'Предпросмотр выдачи',exact:true});
  const confirm=button(preview,'Подтвердить выдачу');
  const consent=preview.getByRole('checkbox',{name:/Подтверждаю выдачу комплекта/});
  const endpoint=origin+'/api/service-orders/'+id;
  async function submit(action,control){
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url()===endpoint+'/'+action && r.request().method()==='POST'),
      control.click(),
    ]);
    assert.equal(response.status(),200,action);
    return {payload:response.request().postDataJSON(),result:await response.json()};
  }
  async function open(){
    const {payload,result}=await submit('preview',button(dialog,'Предпросмотр выдачи'));
    assert.deepEqual(payload,{revision});
    await preview.waitFor();
    const details=await preview.innerText();
    for(const text of ['Комплект №'+number,'Версия клиента №1','Редакция №'+revision,owner+'@example.test']){
      assert.ok(details.includes(text),'Missing preview detail: '+text);
    }
    const paper=preview.getByRole('article',{name:'Договор без печати и подписи'});
    const content=await paper.innerText();
    for(const text of [expected.title,expected.heading,expected.text,doc.versions[0].sections[1].content])
      assert.ok(content.includes(text),'The full saved draft must be shown for confirmation');
    assert.ok(!content.includes(latest));
    assert.ok(!details.includes('Тестовый заказ. Вместо печати'),'Paid order must use the configured mark');
    assert.equal(await paper.locator('img,canvas,embed,object').count(),0);
    assert.ok(!await consent.isChecked());
    assert.ok(await confirm.isDisabled());
    await fits(page);
    return result.preview.token;
  }
  let token=await open();
  if(width===390){
    // Leaving the preview cancels consent without approving the order.
    await consent.check();
    await button(preview,'Вернуться к редактированию').click();
    await preview.waitFor({state:'hidden'});
    assert.equal(await textField(dialog).inputValue(),expected.text);
    token=await open();
  }
  const approvals=()=>db.prepare('SELECT * FROM review_approvals WHERE order_id=? ORDER BY number').bind(id).all().results;
  assert.equal(approvals().length,number-1);
  await consent.check();
  const {payload,result}=await submit('issue',confirm);
  assert.match(payload.requestId,/^[a-f0-9-]{36}$/i);
  assert.deepEqual(payload,{token,revision,confirm:true,requestId:payload.requestId});
  assert.equal(result.approval.number,number);
  assert.equal(result.approval.revision,revision);
  await dialog.getByText('Выдача подтверждена',{exact:true}).first().waitFor();
  assert.ok(await button(dialog,'Сохранить правки').isHidden());
  assert.ok(await button(dialog,'Предпросмотр выдачи').isHidden());
  assert.ok(!await textField(dialog).isEditable());
  assert.equal(approvals().length,number);
  assert.equal(approvals().at(-1).request_id,payload.requestId);
  assert.equal(approvals().at(-1).reviewer_id,reviewer);
  await fits(page);
}

const bundles=page=>page.getByRole('region',{name:'Проверенные договоры',exact:true});
const bundle=(page,number)=>bundles(page).getByRole('article',{name:'Комплект №'+number,exact:true});
const chatBundle=(page,number)=>chat(page).locator('li[data-issue="'+number+'"]');
const correction=page=>button(bundles(page),'Исправить мою ошибку');
const formats=[['word','Скачать Word'],['pdf','Скачать PDF']];

async function checkBundles(page,id,numbers){
  await bundle(page,numbers[0]).waitFor();
  assert.deepEqual(await bundles(page).getByRole('heading',{level:3}).allTextContents(),
    numbers.map(n=>'Комплект №'+n),'Newest issue must be displayed first, older versions remain available');
  await bundle(page,numbers[0]).getByText('Актуальный',{exact:true}).waitFor();
  for(const number of numbers){
    for(const entry of [bundle(page,number),chatBundle(page,number)]){
      await entry.waitFor();
      assert.equal(await entry.count(),1);
      for(const [type,name] of formats){
        const link=entry.getByRole('link',{name,exact:true});
        assert.equal(await link.getAttribute('href'),'/api/service-orders/'+id+'/issues/'+number+'/'+type);
      }
    }
  }
  assert.equal(await page.locator('a[href$="/signature"]').count(),0);
  await fits(page);
}

async function downloadPair(page,entry,id,number,expected){
  const archive=db.prepare('SELECT docx_hash,pdf_hash FROM review_issues WHERE order_id=? AND number=?').bind(id,number).first();
  const hashes={};
  for(const [type,name] of formats){
    const link=entry.getByRole('link',{name,exact:true});
    const [download]=await Promise.all([page.waitForEvent('download'),link.click()]);
    try {
      assert.match(download.suggestedFilename(),type==='word'?/\.docx$/i:/\.pdf$/i);
      const bytes=await collect(await download.createReadStream());
      hashes[type]=createHash('sha256').update(bytes).digest('hex');
      if(type==='word'){
        assert.equal(bytes.readUInt32LE(0),0x04034b50);
        assert.ok(bytes.includes(Buffer.from(expected)),'Word download must contain the selected reviewed edition');
        assert.equal(hashes.word,archive.docx_hash);
      }else{
        assert.match(bytes.subarray(0,8).toString(),/^%PDF-/);
        assert.equal(hashes.pdf,archive.pdf_hash);
      }
    } finally {await download.delete();}
  }
  return hashes;
}

async function correctionFlow(client,operator,id,doc,width,expected){
  await review(operator).locator('[data-review="issued"]').waitFor();
  assert.equal(await editControl(operator).count(),0);
  await checkBundles(operator,id,[1]);
  await client.bringToFront();
  await client.reload();
  await checkBundles(client,id,[1]);
  assert.equal(await correction(client).count(),0);
  const original=await downloadPair(client,bundle(client,1),id,1,expected.text);

  await operator.bringToFront();
  await correction(operator).click();
  const reason=bundles(operator).getByRole('textbox',{name:'Причина исправления',exact:true});
  const submit=button(bundles(operator),'Начать исправление');
  await bundles(operator).getByText(/нужно оформить новый заказ/).waitFor();
  await reason.fill('  Да  ');
  assert.ok(await submit.isDisabled(),'A short reason must not start a correction');
  const explanation='Исправляю опечатку в обозначении поставщика.';
  await reason.fill(explanation);
  const [response]=await Promise.all([
    operator.waitForResponse(r=>r.url()===origin+'/api/service-orders/'+id+'/correction'&&r.request().method()==='POST'),
    submit.click(),
  ]);
  assert.equal(response.status(),200);
  assert.equal((await response.json()).review.status,'working');
  const request=response.request().postDataJSON();
  assert.deepEqual(request,{number:1,reason:explanation,requestId:request.requestId});
  assert.match(request.requestId,/^[a-f0-9-]{36}$/i);
  await review(operator).locator('[data-review="working"]').waitFor();
  assert.equal(await correction(operator).count(),0);
  await bundle(operator,1).waitFor();
  const dialog=await openEditor(operator);
  assert.equal(await textField(dialog).inputValue(),expected.text);
  const corrected='Поставщик ООО «Тест» передаёт товар в течение пяти рабочих дней с даты оплаты.';
  await textField(dialog).fill(corrected);
  const saved=await saveDraft(operator,id,200);
  assert.equal(saved.revision,2,'A correction starts with a new copy of the previously issued revision');
  await dialog.getByText(/Сохранено/).first().waitFor();
  await approveDraft(operator,id,doc,width,{...expected,text:corrected},2,3);
  await button(dialog,'Закрыть редактор').click();
  await review(operator).locator('[data-review="issued"]').waitFor();
  await checkBundles(operator,id,[2,1]);
  await client.bringToFront();
  await client.reload();
  await checkBundles(client,id,[2,1]);
  assert.equal(await correction(client).count(),0);
  assert.ok(!(await client.locator('body').innerText()).includes(explanation),'Private reason stays with the reviewer');
  const current=await downloadPair(client,chatBundle(client,2),id,2,corrected);
  assert.notEqual(current.word,original.word);
  assert.notEqual(current.pdf,original.pdf);
  assert.deepEqual(await downloadPair(client,chatBundle(client,1),id,1,expected.text),original,
    'The original chat entry must keep serving the exact first pair after a correction');
}

async function editContract(client,operator,id,doc,width){
  const dialog=await openEditor(operator);
  const title=dialog.getByLabel('Название договора',{exact:true});
  const outline=dialog.getByLabel('Оглавление',{exact:true});
  const heading=dialog.getByLabel('Заголовок раздела',{exact:true});
  const text=textField(dialog);
  const edited='Поставщик передаёт товар в течение пяти рабочих дней с даты оплаты.';
  const editTitle='Поставка по согласованному графику';
  const editHeading='Уточнённый срок поставки';
  const alternate='Правки со второго устройства, которые необходимо сохранить у себя.';
  assert.equal(await outline.inputValue(),'term');
  assert.equal(await title.inputValue(),doc.title);
  assert.equal(await text.inputValue(),first);
  await title.fill(editTitle);
  await heading.fill(editHeading);
  await text.fill(edited);
  await outline.selectOption('payment');
  assert.equal(await text.inputValue(),doc.versions[0].sections[1].content);
  await outline.selectOption('term');
  assert.equal(await text.inputValue(),edited);
  await dialog.getByText('Есть несохранённые изменения',{exact:true}).waitFor();
  assert.ok(await button(dialog,'Предпросмотр выдачи').isDisabled());
  await button(dialog,'Закрыть редактор').click();
  await button(dialog,'Продолжить редактирование').click();
  assert.equal(await text.inputValue(),edited);
  await button(dialog,'Сравнить').click();
  const original=dialog.getByRole('article',{name:'Исходный текст'});
  const changes=dialog.getByRole('article',{name:'Моя редакция'});
  assert.ok((await original.innerText()).includes(first));
  assert.ok((await changes.innerText()).includes(edited));
  assert.ok(!(await original.innerText()).includes(latest));
  await fits(operator);
  await button(dialog,'Редактировать').click();
  assert.equal(await heading.inputValue(),editHeading);

  // On the mobile path another independent desktop session has an unsaved revision 0.
  const second=width===390?await session(reviewer,1280):null;
  try{
    if(second){
      await second.goto(origin+'/admin?tab=tasks&task='+id);
      const old=await openEditor(second);
      assert.equal(await textField(old).inputValue(),first);
      await textField(old).fill(alternate);
    }
    await operator.bringToFront();
    const saved=await saveDraft(operator,id,200);
    assert.equal(saved.revision,0);
    assert.equal(saved.title,editTitle);
    assert.deepEqual(saved.sections,[{id:'term',title:editHeading,content:edited},doc.versions[0].sections[1]]);
    await dialog.getByText(/Сохранено/).first().waitFor();
    await button(dialog,'Закрыть редактор').click();
    await dialog.waitFor({state:'hidden'});

    if(second){
      await second.bringToFront();
      const stale=editor(second);
      const failed=await saveDraft(second,id,409);
      assert.equal(failed.revision,0);
      await stale.getByText(/На сервере уже есть другая редакция/).first().waitFor();
      assert.equal(await textField(stale).inputValue(),alternate);
      assert.ok(await button(stale,'Сохранить правки').isHidden());
      assert.equal(await textField(stale).getAttribute('readonly'),'');
      assert.ok(await button(stale,'Скопировать мои правки').isEnabled());
      await button(stale,'Закрыть редактор').click();
      await button(stale,'Выйти без сохранения').click();
      await stale.waitFor({state:'hidden'});
    }
  }finally{
    await second?.context().close();
  }

  await operator.bringToFront();
  await operator.reload();
  await openEditor(operator);
  assert.equal(await title.inputValue(),editTitle);
  assert.equal(await text.inputValue(),edited);
  await fits(operator);
  const expected={title:editTitle,heading:editHeading,text:edited};
  await approveDraft(operator,id,doc,width,expected,1,1);
  await button(dialog,'Закрыть редактор').click();
  await correctionFlow(client,operator,id,doc,width,expected);
  await button(review(client),'Открыть отправленную версию').click();
  const sent=review(client).getByRole('article',{name:'Отправленная версия'});
  await sent.getByText(first,{exact:true}).waitFor();
  assert.ok(!(await sent.innerText()).includes(edited));
  assert.equal(await editControl(client).count(),0);
  const source=db.prepare('SELECT body,ai_operations_used AS used FROM documents WHERE id=?').bind(doc.id).first();
  assert.equal(source.used,0);
  assert.deepEqual(JSON.parse(source.body),doc);
}

async function scenario(width,packageId){
  const {id,doc,dueAt}=purchase(packageId);
  const attempts=width===390?[]:undefined;
  const [client,operator]=await Promise.all([session(owner,width,attempts),session(reviewer,width)]);
  const task=button(operator,'Открыть задачу — '+doc.title);
  const card=review(operator),start=button(card,'Взять в работу');
  const panel=review(client);
  const choose=panel.getByLabel('Версия для проверки');
  const confirm=panel.getByRole('checkbox',{name:/Подтверждаю выбор версии/});
  const send=button(panel,'Отправить Андрею');
  try{
    await Promise.all([client.goto(origin+'/documents'),operator.goto(origin+'/admin')]);
    await button(client,'Разберусь самостоятельно').click();
    const urgency=packageId==='video'?'soon':'overdue';
    const dueIso=new Date(dueAt).toISOString();
    const filter=client.locator('.cdoc-filters button[data-filter="handoff"]');
    await filter.click();
    assert.equal(await filter.getAttribute('aria-pressed'),'true');
    assert.equal(await client.locator('.cdoc-row[data-handoff="waiting"]').count(),1);
    const date=client.locator('.cdoc-row .customer-deadline-date[data-urgency="'+urgency+'"] time[datetime="'+dueIso+'"]');
    await date.waitFor();
    await client.waitForFunction(()=>document.querySelector('.top-date')?.textContent===
      new Date().toLocaleDateString('ru-RU',{day:'numeric',month:'long'}));
    const clock=timeZone=>new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit',timeZone}).format(dueAt);
    assert.ok((await date.textContent()).includes(clock(clientZone(width))));
    await client.getByRole('link',{name:doc.title,exact:true}).click();
    await client.waitForURL(u=>u.searchParams.get('document')===doc.id);
    await choose.waitFor();
    assert.equal(new URL(client.url()).hash,'#review');
    if(urgency==='overdue')await panel.locator('.customer-handoff[data-urgency="overdue"]').waitFor();
    await panel.locator('.customer-deadline-date[data-urgency="'+urgency+'"] time[datetime="'+dueIso+'"]').waitFor();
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

    // Both queues share the original clock even before customer handoff.
    if(urgency==='overdue'){
      const waiting=operator.locator('.op-queue-switch button[data-stage="awaiting_client"]');
      await waiting.locator('.op-queue-count').filter({hasText:'1'}).waitFor();
      assert.equal(await task.count(),0);
      await waiting.click();
      await operator.locator('.op-queue-row[data-awaiting-client="true"]').waitFor();
    }else await operator.getByLabel('Этап исполнения').selectOption(urgency);
    await operator.locator('.op-queue-row .opd-deadline[data-urgency="'+urgency+'"]').first().waitFor();
    // Prior to submission the operator sees the deadline but has no document access.
    await task.click();
    await card.locator('[data-review="waiting"]').waitFor();
    if(urgency==='overdue')await card.locator('.opd-handoff[data-urgency="overdue"]').waitFor();
    for(const service of ['review',packageId]){
      await operator.locator('[aria-label="Сроки исполнения"] [data-service="'+service+'"][data-urgency="'+urgency+'"]').waitFor();
    }
    const staffTime=operator.locator('.opd-deadlines [data-service="review"] time');
    assert.ok((await staffTime.textContent()).includes(clock('Europe/Moscow')+' МСК'));
    assert.equal(await editControl(operator).count(),0);
    assert.equal(await chat(client).count(),0);
    assert.equal(await chat(operator).count(),0);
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
    if(urgency==='overdue')await panel.locator('.customer-handoff-sent').waitFor();
    await button(panel,'Открыть отправленную версию').click();
    const sent=panel.getByRole('article',{name:'Отправленная версия'});
    await sent.getByText(first,{exact:true}).waitFor();
    assert.ok(!(await sent.innerText()).includes(latest));

    await operator.reload();
    await operator.getByLabel('Этап исполнения').selectOption('submitted');
    await task.click();
    await card.locator('[data-review="submitted"]').waitFor();
    assert.equal(await editControl(operator).count(),0);
    await card.getByRole('heading',{name:'Версия №1'}).waitFor();
    if(urgency==='overdue')await card.locator('.opd-late-handoff').waitFor();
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
    await conversation(client,operator,id,attempts);
    await operator.goto(origin+'/admin?tab=tasks&task='+id);
    await card.locator('[data-review="working"]').waitFor();
    await chat(operator).getByText('Посмотрите приложенные пояснения.',{exact:true}).waitFor();
    await editContract(client,operator,id,doc,width);
    const row=db.prepare('SELECT * FROM order_reviews WHERE order_id=?').bind(id).first();
    assert.equal(row.reviewer_id,reviewer);
    assert.equal(row.version_number,1);
    assert.equal(row.request_id,body.requestId);
    assert.equal(row.due_at,dueAt);
    assert.equal(row.state,'issued');
    assert.deepEqual(JSON.parse(row.snapshot).sections,doc.versions[0].sections);
  }finally{
    await Promise.all([client,operator].map(async page=>{
      await page.context().unrouteAll({behavior:'wait'});
      await page.context().close();
    }));
  }
}

async function reworkScenario(){
  const {id,doc,dueAt}=purchase('video');
  const [client,operator]=await Promise.all([session(owner,390),session(reviewer,390)]);
  const panel=review(client),card=review(operator);
  const reason='Укажите срок передачи оборудования в рабочих днях.';
  const improved='Партия товара будет доставлена в течение семи рабочих дней.';
  const privateNote='Личная редакция Андрея до уточнения срока.';
  try{
    await client.goto(origin+'/documents');
    await button(client,'Разберусь самостоятельно').click();
    await client.locator('.cdoc-row[href*="'+doc.id+'"]').click();
    await panel.getByLabel('Версия для проверки').selectOption('1');
    await panel.getByRole('checkbox').check();
    await transition(client,id,button(panel,'Отправить Андрею'),'POST');
    await button(panel,'Заменить версию').click();
    await panel.getByRole('checkbox').check();
    const replace=await transition(client,id,button(panel,'Подтвердить замену'),'POST');
    assert.equal(replace.expectedHandoff,1);
    await panel.getByText('Версия 2 отправлена Андрею',{exact:true}).waitFor();
    // Two more explicit replacements keep the same two saved documents but span multiple history pages.
    for(const n of [1,2]){
      await button(panel,'Заменить версию').click();
      await panel.getByRole('checkbox').check();
      const another=await transition(client,id,button(panel,'Подтвердить замену'),'POST');
      assert.equal(another.number,n);
      await panel.getByText('Версия '+n+' отправлена Андрею',{exact:true}).waitFor();
    }
    await operator.goto(origin+'/admin?tab=tasks&task='+id);
    await card.getByRole('heading',{name:'Версия №2'}).waitFor();
    assert.equal((await transition(operator,id,button(card,'Взять в работу'),'PATCH')).expectedHandoff,4);
    const draft=await openEditor(operator);
    await textField(draft).fill(privateNote);
    await saveDraft(operator,id,200);
    await button(draft,'Закрыть редактор').click();
    await button(card,'Отправить на доработку').click();
    const request=button(card,'Запросить правки');
    assert.ok(await request.isDisabled());
    await card.getByRole('textbox',{name:'Что нужно исправить?'}).fill(reason);
    const sent=await transition(operator,id,request,'PATCH');
    assert.equal(sent.revision,1);
    await card.getByText('Ждём правок клиента',{exact:true}).waitFor();
    assert.equal(await editControl(operator).count(),0);
    await client.bringToFront();
    await panel.locator('.version-reason').filter({hasText:reason}).waitFor();
    await chat(client).getByText(reason,{exact:false}).waitFor();
    assert.ok(!(await panel.innerText()).includes(privateNote));
    assert.equal(await button(panel,'Заменить версию').count(),0);
    assert.equal(await button(panel,'Отправить исправленную версию').count(),0);
    await panel.getByRole('link',{name:'К тексту договора'}).click();
    await button(client.locator('.document-toolbar'),'Редактировать').click();
    await client.locator('#section-term textarea').fill(improved);
    await client.locator('[data-guide="save-edits"]').click();
    const corrected=button(panel,'Отправить исправленную версию');
    await corrected.waitFor();
    assert.ok(await corrected.isDisabled());
    const changes=panel.getByRole('region',{name:'Изменения с версии 2 до 3'});
    await changes.locator('.version-clauses ins').filter({hasText:'семи'}).waitFor();
    await changes.locator('.version-clauses del').filter({hasText:'двух'}).waitFor();
    assert.deepEqual(await changes.locator('.version-clauses p').allTextContents(),['Было'+latest,'Стало'+improved]);
    await fits(client);
    await panel.getByRole('checkbox').check();
    const response=await transition(client,id,corrected,'POST');
    assert.equal(response.expectedHandoff,4);
    assert.equal(response.respondToChanges,true);
    await panel.getByText('Андрей проверяет договор',{exact:true}).waitFor();
    assert.equal(await corrected.count(),0);
    await button(panel,'Открыть отправленную версию').click();
    await panel.getByRole('article',{name:'Отправленная версия'}).getByText(improved).waitFor();
    assert.equal(await panel.locator('summary').filter({hasText:'Мой сохранённый текст'}).count(),0);
    await operator.bringToFront();
    await card.getByRole('heading',{name:'Версия №3'}).waitFor();
    const diff=card.getByRole('region',{name:'Изменения с версии 2 до 3'});
    await diff.locator('.version-clauses ins').filter({hasText:'семи'}).waitFor();
    await diff.locator('.version-clauses del').filter({hasText:'двух'}).waitFor();
    assert.match(await card.locator('.version-history select option').first().innerText(),/МСК/);
    await card.getByText('Мой сохранённый текст до доработки',{exact:true}).click();
    await card.getByText(privateNote,{exact:true}).waitFor();
    await button(card,'Показать более ранние отправки').click();
    const history=card.getByLabel('Сравнить с предыдущей отправкой');
    await history.locator('option[value="3"]').waitFor({state:'attached'});
    assert.equal(await history.inputValue(),'3');
    assert.equal(await button(card,'Показать более ранние отправки').count(),0);
    await card.getByRole('region',{name:'Изменения с версии 1 до 3'}).waitFor();
    await fits(operator);
    const updated=await openEditor(operator);
    assert.equal(await textField(updated).inputValue(),improved);
    await button(updated,'Предпросмотр выдачи').click();
    await updated.getByText('Версия клиента №3',{exact:true}).last().waitFor();
    assert.equal(db.prepare('SELECT due_at FROM order_reviews WHERE order_id=?').bind(id).first().due_at,dueAt);
    await fits(operator);
  }finally{
    await Promise.all([client.context().close(),operator.context().close()]);
  }
}

try{
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
  account(owner);
  account(reviewer);
  await scenario(390,'video');
  await scenario(1280,'consultation');
  await reworkScenario();
  assert.deepEqual(unexpected,[]);
  assert.deepEqual(errors,[]);
  console.log('Review handoff passed: mobile and desktop, version choice, chat, PDF delivery, editor, two-device conflict, unsigned preview, two explicit approvals, correction and immutable downloads through chat and order history.');
}finally{
  try{await browser?.close();}finally{await app.dispose();}
}
