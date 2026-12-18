import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFetchMock, createTestApp } from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE||'playwright';
const {chromium}=await import(isAbsolute(moduleName)?pathToFileURL(resolve(moduleName)).href:moduleName);
const origin='https://criterion.test';
const instruction='Срок передачи исходных документов, срок отправки акта и размеры пеней мы не согласовали, оставьте для них пропуски.';
const original=[
  {id:'subject',title:'Предмет договора',content:'1.1. Техническое обслуживание офиса.'},
  {id:'dutiesA',title:'Обязанности исполнителя',content:'2.1.2. В течение 5 (пяти) рабочих дней предоставить Заказчику акт.'},
  {id:'dutiesB',title:'Обязанности заказчика',content:'3.1.1. Передать Исполнителю документацию в течение 5 рабочих дней.'},
  {id:'liability',title:'Ответственность',content:'6.2. Пени за нарушение срока оказания услуг 0,1% от стоимости.\n6.3. За просрочку оплаты Заказчиком начисляются пени 0,1% в день.'},
];
const targets={'2.1.2':'5 (пяти) рабочих дней','3.1.1':'5 рабочих дней','6.2':'0,1%','6.3':'0,1%'};
const points=Object.keys(targets);
function withBlanks(accepted){
  return original.map(section=>({...section,content:section.content.split('\n').map(line=>{
    const point=accepted.find(key=>line.startsWith(key+'. '));
    return point?line.replace(targets[point],'<…>'):line;
  }).join('\n')}));
}

// The full site and SQLite are real. Both server-side providers and all non-local
// browser destinations are isolated, including for the last operation in a paid plan.
const fetchMock=createFetchMock();
let calls=0;
fetchMock.get('http://127.0.0.1:8100').intercept({method:'POST',path:'/analyze'})
  .reply(200,JSON.stringify({profile:'ru-contract-v2',offsetUnit:'utf16',spans:[]})).persist();
fetchMock.get('https://api.openai.com').intercept({method:'POST',path:'/v1/chat/completions'}).reply(200,req=>{
  const data=JSON.parse(JSON.parse(req.body).messages[1].content);
  assert.equal(data.requestedChange,instruction);
  const sections=withBlanks(points);
  if (data.candidateDraft) assert.deepEqual(data.candidateDraft.sections,sections);
  sections[0].content='1.1. UNREQUESTED';
  calls++;
  return JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({sections,issues:[]})}}]});
}).persist();

const app=await createTestApp({fetchMock,bindings:{
  OPENAI_API_KEY:'synthetic-fixture',PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',
  PII_ANALYZER_TOKEN:'fixture-only-local-analysis-0000000000',
}});
let cookie='',browser;
async function api(path,method='GET',body,status=200){
  const res=await app.dispatchFetch(origin+path,{method,headers:{cookie,Origin:origin,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined});
  assert.equal(res.status,status,method+' '+path);
  if(res.headers.has('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0];
  return res.json();
}
async function seed(){
  const doc=await api('/api/documents','POST',{kind:'services',mode:'ai'},201);
  const db=app.database();
  const contract=JSON.parse(db.prepare('SELECT body FROM documents WHERE id=?').bind(doc.id).first().body);
  contract.stage='review';
  contract.engine='ai';
  contract.sections=original;
  contract.versions=[{number:1,at:contract.createdAt,label:'Первый черновик',sections:original,issues:[]}];
  db.prepare("UPDATE documents SET body=?,stage='review',billing_state='paid',ai_operations_used=1 WHERE id=?")
    .bind(JSON.stringify(contract),doc.id).run();
  return '/api/documents/'+doc.id;
}
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});

async function scenario(width,mode){
  const path=await seed(), initial=await api(path);
  const patches=[], callsBefore=calls;
  const context=await browser.newContext({viewport:{width,height:width<600?800:900},serviceWorkers:'block',reducedMotion:'reduce'});
  try{
    await context.addCookies([{name:cookie.split('=')[0],value:cookie.split('=')[1],url:origin,secure:true,httpOnly:true}]);
    await context.route('**/*',async route=>{
      const req=route.request(), url=new URL(req.url());
      if(url.origin!==origin)return route.abort();
      if(req.method()==='PATCH' && url.pathname===path)patches.push(req.postDataJSON());
      const response=await route.fetch({url:app.origin+url.pathname+url.search,maxRedirects:0,
        headers:{...(await req.allHeaders()),'sec-fetch-site':'same-origin'}});
      try{await route.fulfill({response});}finally{await response.dispose();}
    });
    const page=await context.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(origin+'/?document='+initial.id);
    const dialog=page.getByRole('dialog',{name:'Предпросмотр правок'});
    const submit=dialog.locator('.revision-apply');
    const card=point=>dialog.locator(`[data-point="${point}"]`);
    const decide=(point,accept)=>button(card(point),accept?'Принять':'Отклонить');
    async function patch(control,status=200){
      const [response]=await Promise.all([
        page.waitForResponse(r=>r.url()===origin+path&&r.request().method()==='PATCH'),
        control.click(),
      ]);
      assert.equal(response.status(),status);
    }
    await page.locator('#revision-text').fill(instruction);
    await patch(page.locator('.revision-input button'));
    await dialog.waitFor();
    const staged=await api(path), preview=staged.pendingRevision;
    assert.equal(staged.billing.aiRemaining,0);
    assert.deepEqual(staged.sections,initial.sections);
    assert.deepEqual(staged.messages,initial.messages);
    assert.deepEqual(staged.versions,initial.versions);
    assert.equal(preview.changes.length,points.length);
    assert.equal(await submit.isDisabled(),true);
    assert.ok(await dialog.evaluate(el=>{
      const r=el.getBoundingClientRect();
      return r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1&&el.scrollWidth<=el.clientWidth+1;
    }),'dialog fits viewport '+width);
    for(const {point,id} of preview.changes){
      const row=card(point);
      assert.equal(await row.getAttribute('data-change-id'),id);
      assert.equal(await row.locator('del').textContent(),targets[point]);
      assert.equal(await row.locator('ins').textContent(),'<…>');
    }
    assert.ok(!(await dialog.innerText()).includes('UNREQUESTED'));
    assert.ok(await dialog.evaluate(el=>{
      const before=getComputedStyle(el.querySelector('del')), after=getComputedStyle(el.querySelector('ins'));
      return before.color!==after.color&&before.backgroundColor!==after.backgroundColor;
    }),'deletion and insertion must be visibly distinct');
    if(mode==='partial'){
      await decide('2.1.2',false).click();
      assert.equal(await decide('2.1.2',false).getAttribute('aria-pressed'),'true');
      await decide('2.1.2',true).click();
      assert.equal(await decide('2.1.2',false).getAttribute('aria-pressed'),'false');
      await decide('2.1.2',true).click();
      assert.equal(await decide('2.1.2',true).getAttribute('aria-pressed'),'false');
      await page.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden'});
      await button(page,'Просмотреть правки').click();
      await dialog.waitFor();
      await page.reload();
      await dialog.waitFor();
      assert.equal((await api(path)).pendingRevision.id,preview.id);
      await decide('2.1.2',true).click();
      await decide('3.1.1',false).click();
      await decide('6.2',false).click();
      assert.equal(await submit.isDisabled(),true);
      await decide('6.3',true).click();
    }else{
      await button(dialog,mode==='none'?'Отклонить все':'Принять все').click();
    }
    assert.equal(await submit.isEnabled(),true);
    assert.deepEqual(patches,[{action:'revise',revision:initial.revision,text:instruction}]);
    assert.deepEqual((await api(path)).sections,initial.sections);
    const accepted=mode==='partial'?['2.1.2','6.3']:mode==='none'?[]:points;
    const ids=preview.changes.filter(c=>accepted.includes(c.point)).map(c=>c.id).sort();
    await page.screenshot({path:'tmp/pdfs/revision-'+mode+'-'+width+'.png'});
    if(mode==='stale'){
      // Another tab discarded this proposal. The old selection must not win.
      await api(path,'PATCH',{action:'resolveRevision',revision:staged.revision,previewId:preview.id,acceptedIds:[]});
      await patch(submit,409);
      const refresh=button(dialog,'Открыть актуальную версию');
      await refresh.waitFor();
      assert.ok(await submit.isDisabled());
      await refresh.click();
    }else{
      await patch(submit);
    }
    await dialog.waitFor({state:'hidden'});
    assert.equal(patches.length,2);
    const {acceptedIds,...metadata}=patches[1];
    assert.deepEqual(metadata,{action:'resolveRevision',revision:staged.revision,previewId:preview.id});
    assert.deepEqual(acceptedIds.sort(),ids);
    if(mode!=='stale')await page.reload();
    await page.locator('#section-liability').waitFor();
    const saved=await api(path);
    assert.ok(!saved.pendingRevision);
    assert.equal(saved.billing.aiRemaining,0);
    assert.equal(calls,callsBefore+2,'no model calls when selecting, reloading or confirming');
    const applied=mode==='stale'?[]:accepted;
    assert.deepEqual(saved.sections,withBlanks(applied));
    assert.deepEqual(saved.versions[0],initial.versions[0]);
    assert.equal(saved.versions.length,applied.length?2:1);
    if(applied.length)assert.deepEqual(saved.versions.at(-1).sections,saved.sections);
    else assert.deepEqual(saved.messages,initial.messages);
    for(const s of saved.sections)assert.equal(await page.locator('#section-'+s.id+' p').textContent(),s.content);
  }finally{
    await context.unrouteAll({behavior:'wait'});
    await context.close();
  }
}

try{
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||undefined});
  await mkdir('tmp/pdfs',{recursive:true});
  await api('/api/auth','POST',{action:'register',email:'preview@example.test',password:'Example-Only-Password-2026'},200);
  await scenario(1440,'partial');
  await scenario(390,'partial');
  await scenario(390,'none');
  await scenario(1440,'all');
  await scenario(1440,'stale');
  console.log('Revision preview passed: desktop/mobile, highlights, reload, mixed decisions, accept/reject all, quota, safe PATCH and saved text.');
}finally{
  await browser?.close();
  await app.dispose();
}
