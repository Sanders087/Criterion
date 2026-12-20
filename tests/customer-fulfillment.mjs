import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const role=(scope,kind,name)=>scope.getByRole(kind,{name,exact:true});
const button=(scope,name)=>role(scope,'button',name);
const review=page=>role(page,'region','Проверка договора');
const chat=page=>role(page,'region','Чат заказа');
const task=(origin,id)=>origin+'/admin?tab=tasks&task='+id;
async function submit(page,control,path,method='POST'){
  const [response]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===path&&r.request().method()===method,{timeout:60000}),
    control.click(),
  ]);
  assert.ok(response.ok(),method+' '+path+' returned '+response.status());
  return response.json();
}
async function download(page,link){
  // Chromium cancels native attachment saves across Playwright's HTTPS route.
  // Fetch the rendered link with the actual customer's cookies in the same tab.
  await link.waitFor();
  const href=await link.getAttribute('href');
  assert.equal(new URL(href,page.url()).origin,new URL(page.url()).origin);
  const file=await page.evaluate(async url=>{
    const response=await fetch(url,{redirect:'error',cache:'no-store'});
    return {status:response.status,disposition:response.headers.get('content-disposition'),
      data:new Uint8Array(await response.arrayBuffer()).toBase64()};
  },href);
  assert.equal(file.status,200);
  assert.match(file.disposition,/^attachment;/i);
  return Buffer.from(file.data,'base64');
}
async function letter(mail,from,subject){
  for(let i=0;i<80;i++){
    const hits=mail.slice(from).filter(m=>m.subject===subject);
    if(hits.length){assert.equal(hits.length,1);return hits[0];}
    await delay(100);
  }
  assert.fail('No local mail for '+subject);
}
async function message(page,text){
  const thread=chat(page);
  await role(thread,'textbox','Сообщение').fill(text);
  await button(thread,'Отправить сообщение').click();
  await thread.locator('[data-mine=true]').getByText(text,{exact:true}).waitFor();
}
async function reload(page){
  await page.bringToFront();
  await page.reload();
}

async function editCustomer(page,documentId,version){
  await button(page,'Редактировать').tap();
  const field=page.locator('.contract-paper #section-other textarea');
  await field.fill((await field.inputValue())+' Редакция клиента V'+version+'.');
  const data=await submit(page,page.locator('[data-guide=save-edits]'),'/api/documents/'+documentId,'PATCH');
  assert.equal(data.versions.at(-1).number,version);
  await field.waitFor({state:'hidden'});
}

async function handoff({customer,operator,documentId,orderId,origin,checkLayout,db,path,packageId}){
  const panel=review(customer),choose=panel.getByLabel('Версия для проверки');
  const consent=panel.getByRole('checkbox',{name:/Подтверждаю выбор версии/});
  const send=button(panel,'Отправить Андрею');
  await choose.waitFor();
  if(packageId==='video'){
    await editCustomer(customer,documentId,2);
    await editCustomer(customer,documentId,3);
  }
  const doc=JSON.parse(db.prepare('SELECT body FROM documents WHERE id=?').bind(documentId).first().body);
  const number=Number(await choose.inputValue());
  assert.equal(number,Math.max(...doc.versions.map(v=>v.number)));
  assert.ok(await send.isDisabled());
  await button(panel,'Посмотреть текст версии').click();
  await role(panel,'article','Текст выбранной версии').waitFor();
  await checkLayout(customer,'handoff');
  await consent.check();
  await submit(customer,send,path+'/review');
  await panel.getByText('Версия '+number+' отправлена Андрею',{exact:true}).waitFor();
  if(packageId==='video'){
    assert.equal(number,3);
    await editCustomer(customer,documentId,4);
  }
  const row=db.prepare('SELECT version_number,snapshot FROM order_reviews WHERE order_id=?').bind(orderId).first();
  assert.equal(row.version_number,number);
  assert.deepEqual(JSON.parse(row.snapshot).sections,doc.versions.find(v=>v.number===number).sections);
  await operator.bringToFront();
  await operator.goto(task(origin,orderId));
  const card=review(operator);
  await card.locator('[data-review="submitted"]').waitFor();
  await submit(operator,button(card,'Взять в работу'),path+'/review','PATCH');
  await card.locator('[data-review="working"]').waitFor();
  await reload(customer);
  await panel.getByText('Андрей проверяет договор',{exact:true}).waitFor();
  const question='Проверьте формулировку первого раздела.';
  await message(customer,question);
  await operator.bringToFront();
  await chat(operator).locator('[data-mine=false]').getByText(question,{exact:true}).waitFor();
  const answer='Уточню первый раздел и пришлю оба файла.';
  if(packageId==='video'){
    await chat(operator).getByLabel('Прикрепить файл',{exact:true}).setInputFiles({
      name:'notes.pdf',mimeType:'application/pdf',
      buffer:Buffer.from('%PDF-1.7\n%Synthetic chat file\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n')
    });
    await button(chat(operator),'Убрать файл').waitFor();
  }
  await message(operator,answer);
  await checkLayout(operator,'review-chat');
  await customer.bringToFront();
  await chat(customer).locator('[data-mine=false]').getByText(answer,{exact:true}).waitFor();
  if(packageId==='video'){
    const file=await download(customer,chat(customer).getByRole('link',{name:/notes\.pdf/i}));
    assert.ok(file.includes(Buffer.from('Synthetic chat file')));
  }
  await checkLayout(customer,'customer-chat');
}

async function issue({customer,operator,path,checkLayout,mail,packageId}){
  const before=mail.length;
  await operator.bringToFront();
  await button(review(operator),'Открыть редактор').click();
  const dialog=role(operator,'dialog','Редактор договора');
  const field=role(dialog,'textbox','Текст раздела');
  const change='Стороны согласовали формулировку первого раздела.';
  await field.fill((await field.inputValue())+' '+change);
  await submit(operator,button(dialog,'Сохранить правки'),path+'/editor','PATCH');
  await dialog.getByText(/Сохранено/).first().waitFor();
  await submit(operator,button(dialog,'Предпросмотр выдачи'),path+'/preview');
  const preview=role(dialog,'region','Предпросмотр выдачи');
  const confirm=button(preview,'Подтвердить выдачу');
  await preview.waitFor();
  assert.ok((await role(preview,'article','Договор без печати и подписи').innerText()).includes(change));
  assert.ok(await confirm.isDisabled());
  await checkLayout(operator,'issue-preview');
  await preview.getByRole('checkbox',{name:/Подтверждаю выдачу комплекта/}).check();
  const approved=await submit(operator,confirm,path+'/issue');
  assert.equal(approved.approval.number,1);
  await dialog.getByText('Выдача подтверждена',{exact:true}).first().waitFor();
  await button(dialog,'Закрыть редактор').click();
  await dialog.waitFor({state:'hidden'});
  await reload(customer);
  const entry=chat(customer).locator('li[data-issue="1"]');
  await entry.waitFor();
  const sent=await letter(mail,before,'Проверенный договор — Criterion');
  assert.equal(sent.attachments.length,2);
  for(const [type,name,ext] of [['word','Скачать Word','.docx'],['pdf','Скачать PDF','.pdf']]){
    const link=role(entry,'link',name);
    assert.equal(await link.getAttribute('href'),path+'/issues/1/'+type);
    const bytes=await download(customer,link);
    if(type==='word'){
      assert.equal(bytes.readUInt32LE(0),0x04034b50);
      assert.ok(bytes.includes(Buffer.from(change)));
      if(packageId==='video'){
        assert.ok(bytes.includes(Buffer.from('Редакция клиента V3')));
        assert.ok(!bytes.includes(Buffer.from('Редакция клиента V4')));
      }
    }else assert.equal(bytes.toString('ascii',0,5),'%PDF-');
    assert.ok(bytes.equals(Buffer.from(sent.attachments.find(f=>f.filename.endsWith(ext)).content,'base64')),name);
  }
  await role(customer,'region','Ваш заказ').getByText(/Ожидаются результаты/).waitFor();
  await checkLayout(customer,'signed-results');
  return sent.to;
}

async function video({customer,operator,path,checkLayout}){
  await operator.bringToFront();
  const [picker]=await Promise.all([
    operator.waitForEvent('filechooser'),button(chat(operator),'Загрузить с телефона').click(),
  ]);
  await picker.setFiles(fileURLToPath(new URL('./fixtures/circle.mp4',import.meta.url)));
  const dialog=role(operator,'dialog','Видеокружок');
  await dialog.locator('video[aria-label="Предпросмотр видео"]').waitFor();
  await checkLayout(operator,'video-preview');
  await submit(operator,button(dialog,'Отправить видео'),path+'/video','PATCH');
  await dialog.waitFor({state:'hidden'});
  await reload(customer);
  const item=chat(customer).locator('li[data-clip]');
  await button(item,'Воспроизвести').click();
  await customer.waitForFunction(()=>{
    const media=document.querySelector('li[data-clip] video');
    return media?.videoWidth>0&&media.currentTime>0&&!media.muted&&media.volume>0;
  });
  await button(item,'Пауза').click();
  await checkLayout(customer,'video-chat');
  const bytes=await download(customer,role(item,'link','Скачать видео'));
  assert.equal(bytes.toString('ascii',4,8),'ftyp');
}

// Advance only this fake appointment, with all four local representations kept in sync.
function finishHour(db,orderId,google,eventId){
  const event=google.events.get(eventId);
  const end=Date.now()-120000,start=end-3600000;
  const row=db.prepare('SELECT slot_id,event_id FROM consultation_bookings WHERE order_id=?').bind(orderId).first();
  assert.equal(row.event_id,eventId);
  db.writeTransaction(()=>{
    db.prepare('UPDATE consultation_slots SET start_at=? WHERE id=?').bind(start,row.slot_id).run();
    db.prepare('UPDATE consultation_bookings SET start_at=? WHERE order_id=?').bind(start,orderId).run();
    db.prepare('UPDATE payment_orders SET consultation_at=? WHERE id=?').bind(new Date(start).toISOString(),orderId).run();
    db.prepare('UPDATE calendar_jobs SET start_at=? WHERE event_id=?').bind(start,eventId).run();
  });
  event.start.dateTime=new Date(start).toISOString();
  event.end.dateTime=new Date(end).toISOString();
}
async function consultation({customer,operator,orderId,origin,checkLayout,google,mail,db,path},recipient){
  await operator.bringToFront();
  await operator.goto(origin+'/admin?tab=tasks');
  const schedule=operator.locator('details.consultation-schedule');
  await schedule.locator('summary').click();
  const slots=[];
  for(const days of [3,4]){
    const local=new Date(Date.now()+days*86400000).toISOString().slice(0,10)+(days===3?'T18:00':'T20:00');
    const iso=new Date(local+':00+07:00').toISOString();
    const at='[data-slot-at="'+iso+'"]';
    await schedule.getByLabel('Начало по Бангкоку',{exact:true}).fill(local);
    const opened=await submit(operator,button(schedule,'Опубликовать время'),'/api/admin/schedule');
    assert.equal(opened.google.unavailable,false);
    await schedule.locator(at+'[data-state="free"]').waitFor();
    slots.push({iso,at});
  }
  await checkLayout(operator,'published-slots');
  await reload(customer);
  const booking=role(customer,'region','Запись на консультацию');
  const slot=booking.locator('button'+slots[0].at);
  const join=role(booking,'link','Войти в Google Meet');
  await slot.click();
  assert.match(await slot.innerText(),/14:00/);
  const booked=await submit(customer,button(booking,'Подтвердить запись'),path+'/booking');
  assert.equal(booked.google.sync,'synced');
  assert.equal(booked.google.meet,'ready');
  assert.equal(await join.getAttribute('href'),google.url);
  assert.equal(google.events.size,1);
  const id=[...google.events.keys()][0];
  assert.equal(Date.parse(google.events.get(id).start.dateTime),Date.parse(slots[0].iso));
  await checkLayout(customer,'confirmed-meet');
  await operator.bringToFront();
  await operator.goto(task(origin,orderId));
  const panel=operator.locator('.calendar-reviewer');
  const complete=button(operator,'Подтвердить проведение консультации');
  const before=mail.length;
  await button(panel,'Перенести встречу').click();
  const later=panel.locator('button'+slots[1].at);
  assert.match(await later.innerText(),/20:00/);
  await later.click();
  const moved=await submit(operator,button(panel,'Подтвердить перенос'),path+'/booking','PATCH');
  assert.equal(moved.google.sync,'synced');
  assert.equal(google.events.size,1);
  assert.equal(Date.parse(google.events.get(id).start.dateTime),Date.parse(slots[1].iso));
  await operator.locator('.opd-agenda time[datetime="'+slots[1].iso+'"]').waitFor();
  assert.ok(await complete.isDisabled());
  const notice=await letter(mail,before,'Изменилось время консультации в Criterion');
  assert.deepEqual(notice.to,recipient);
  assert.match(notice.text,/14:00.*16:00.*Europe\/Moscow/);
  await reload(customer);
  const time=customer.locator('.customer-appointment time[datetime="'+slots[1].iso+'"]');
  assert.match(await time.innerText(),/16:00/);
  assert.equal(await join.getAttribute('href'),google.url);
  await checkLayout(customer,'rescheduled-meet');
  finishHour(db,orderId,google,id);
  await reload(operator);
  const done=await submit(operator,complete,path,'PATCH');
  assert.equal(done.complete,true);
  await reload(customer);
}

export async function fulfill({customer,operator,app,origin,documentId,orderId,packageId,mail,google,checkLayout}){
  assert.ok(['video','consultation'].includes(packageId));
  const ctx={customer,operator,origin,documentId,orderId,mail,google,db:app.database(),
    path:'/api/service-orders/'+orderId,checkLayout:(page,label)=>checkLayout(page,packageId+'-'+label)};
  await handoff(ctx);
  const recipient=await issue(ctx);
  if(packageId==='video')await video(ctx);
  else await consultation(ctx,recipient);
  await role(customer,'region','Ваш заказ').getByText(/Все результаты получены/).waitFor();
  await ctx.checkLayout(customer,'complete');
  await message(customer,'Спасибо, документы получил.');
}
