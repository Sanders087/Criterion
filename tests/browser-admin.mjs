import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { demoContract } from '../lib/criterion/domain.ts';
import { createTestApp } from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE || 'playwright';
const {chromium}=await import(isAbsolute(moduleName) || moduleName.startsWith('.') ? pathToFileURL(resolve(moduleName)).href : moduleName);
const browser=await chromium.launch({headless:true, executablePath:process.env.BROWSER_EXECUTABLE || undefined});
const unexpected=[], errors=[];
const password='Admin-Synthetic-Browser-Test-2026';
const email=role=>role+'@example.test';
const videoOrder='video-browser-fixture', title='Тестовый договор для проверки панели';
const packageName='Договор с видеоразбором';
let app;

async function session(role,width=1280) {
  const context=await browser.newContext({viewport:{width,height:820},serviceWorkers:'block'});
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
    await page.waitForURL(app.origin+'/');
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
try {
  app=await createTestApp({localOrigin:true,bindings:{
    CRITERION_ADMIN_IDS:'admin', CRITERION_SUPPORT_IDS:'support', CRITERION_ORDER_OPERATORS:'operator',
  }});
  const db=app.database(),now=Date.now();
  for(const role of ['customer','support','operator','admin']){
    const salt=randomBytes(32).toString('hex'), hash=pbkdf2Sync(password,salt,100000,32,'sha256').toString('hex');
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at,email_verified_at) VALUES(?,?,?,?,?,?,?)')
      .bind(role,email(role),hash,salt,'fixture',now,now).run();
  }
  const doc=demoContract();
  doc.id='document-fixture';doc.title=title;
  db.prepare('INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(doc.id,'customer',title,doc.kind,doc.stage,JSON.stringify(doc),doc.createdAt,doc.updatedAt,'paid').run();
  const snapshot={id:'video',name:packageName,amount:99900,signature:true,video:true,consultationMinutes:0,
    contents:['Тестовый договор'],terms:['Сохранённые условия тестового заказа']};
  db.prepare('INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at,package_snapshot,video_url) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .bind(videoOrder,'document-fixture','customer',99900,'fixture','CONFIRMED',now,now,JSON.stringify(snapshot),'https://video.example.test/legacy').run();

  const guest=await session(null);
  await guest.page.goto(app.origin+'/admin');
  await guest.page.waitForURL(/\/auth\?/);
  assert.equal(new URL(guest.page.url()).searchParams.get('return_to'),'/admin');
  await guest.context.close();

  const customer=await session('customer');
  await customer.page.goto(app.origin+'/admin');
  assert.equal(await nav(customer.page).count(),0);
  assert.equal((await read(customer.page,'/api/admin/orders')).status,403);

  const cabinet=app.origin+'/?document='+doc.id;
  await customer.page.goto(cabinet);
  const oldLink=customer.page.getByRole('link',{name:'Открыть персональное видео'});
  await oldLink.waitFor();
  assert.equal(await oldLink.getAttribute('href'),'https://video.example.test/legacy');

  const operator=await session('operator',390);
  const op=operator.page;
  await op.goto(app.origin+'/admin');
  assert.deepEqual(await nav(op).getByRole('link').allTextContents(),['Мои задачи']);
  await op.getByRole('heading',{name:title}).waitFor();
  await fits(op);
  await op.getByRole('searchbox').fill(email('customer'));
  await op.getByRole('button',{name:'Найти',exact:true}).click();
  await op.getByRole('button',{name:'Открыть задачу'}).click();
  await op.getByLabel('Выдать подписанный PDF',{exact:false}).setInputFiles({
    name:'synthetic.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF'),
  });
  await op.getByRole('link',{name:'Скачать выданный PDF'}).waitFor();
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
  await op.getByLabel('Файл видео',{exact:false}).setInputFiles(fixture);
  await op.getByRole('button',{name:'Заменить видео',exact:true}).click();
  await op.getByText('Видео загружено и доступно клиенту.',{exact:true}).waitFor();
  const staffPlayer=op.locator('video[controls]');
  await staffPlayer.waitFor();
  await op.waitForFunction(()=>document.querySelector('video')?.videoWidth===64);
  assert.equal(chunkAttempts,2);
  await customer.page.reload();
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
  await op.getByLabel('Этап исполнения').selectOption('done');
  await op.getByRole('heading',{name:title}).waitFor();
  assert.equal((await read(op,'/api/admin/settings')).status,403);
  const delivered=await read(customer.page,'/api/service-orders/'+videoOrder);
  assert.equal(delivered.status,200);
  assert.equal(delivered.body.complete,true);
  assert.equal(delivered.body.videoFileReady,true);
  await operator.context.close();

  const support=await session('support',390);
  const sp=support.page;
  await sp.goto(app.origin+'/admin');
  await nav(sp).waitFor();
  assert.deepEqual(await nav(sp).getByRole('link').allTextContents(),['Заказы','Платежи','Пользователи']);
  await sp.getByRole('button',{name:packageName}).click();
  await sp.getByRole('region',{name:'Карточка заказа'}).getByText(videoOrder,{exact:true}).waitFor();
  await fits(sp);
  await tab(sp,'Пользователи');
  await sp.getByLabel('Поиск пользователя').fill(email('customer'));
  await sp.getByRole('button',{name:'Найти',exact:true}).click();
  await sp.getByRole('button',{name:email('customer')}).click();
  await sp.getByRole('heading',{name:'Покупки клиента'}).waitFor();
  await sp.getByRole('button',{name:packageName}).waitFor();
  assert.equal((await read(sp,'/api/admin/tasks')).status,403);
  await support.context.close();

  const admin=await session('admin');
  const page=admin.page;
  await page.goto(app.origin+'/admin');
  await page.getByRole('heading',{name:'Обзор продаж'}).waitFor();
  assert.equal(await nav(page).getByRole('link').count(),9);
  await nav(page).getByRole('link',{name:'Пакеты и команда'}).click();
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
  await tab(page,'Состояние сервисов');
  await page.getByRole('heading',{name:'Состояние сервисов'}).waitFor();
  await page.setViewportSize({width:390,height:820});
  await fits(page);
  await tab(page,'Журнал действий');
  await page.getByText('Опубликованы условия пакетов',{exact:true}).waitFor();
  await page.getByText('Опубликован шаблон',{exact:true}).waitFor();
  await page.getByText('Назначена роль',{exact:true}).waitFor();
  await fits(page);
  await admin.context.close();
  assert.deepEqual(unexpected,[]);
  assert.deepEqual(errors,[]);
  console.log('Admin browser checks passed for guests, customers, operators, support and administrators, including mobile layout, inline video playback and seeking, fulfillment, purchase settings, live grants and audit.');
} finally {
  try { await browser.close(); } finally { await app?.dispose(); }
}
