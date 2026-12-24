import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {isAbsolute, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createTestApp} from './node-app.mjs';

const moduleName=process.env.PLAYWRIGHT_MODULE || 'playwright';
const {chromium}=await import(isAbsolute(moduleName) || moduleName.startsWith('.')
  ? pathToFileURL(resolve(moduleName)).href : moduleName);
const production='https://criterion.andreyvitko.com';
const stage='https://criterion-stage-matveygu.msk1.amvera.tech';
const counterId=114907959;
const clarityTag='https://www.clarity.ms/tag/zvy6mfkhnv';
const marker='PRIVATE_METRIKA_TEST';
const testReferrer=production+'/documents?source='+marker;
const app=await createTestApp({bindings:{AUTH_PUBLIC_URL:production,CRITERION_ADMIN_IDS:'metric-staff'}});
const script=`
  const queue=window.ym?.a || [];
  window.ym=(...args)=>{
    (window.metricCalls ||= []).push(args);
    if(args[1]==='init' && args[2].webvisor) {
      // Keep this observer alive even after destruct to catch an unsafe same-document handoff.
      const inspect=()=>{if(document.querySelector('input,textarea,form,[contenteditable="true"]')) window.privateFieldsObserved();};
      inspect();
      new MutationObserver(inspect).observe(document.documentElement,{subtree:true,childList:true});
    }
  };
  for (const args of queue) window.ym(...args);
`;
let browser;
try {
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE || undefined});
  const session=randomBytes(32).toString('hex');
  app.database().prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
    .bind('metric-staff','metric-staff@example.test','fixture','fixture','fixture',Date.now()).run();
  app.database().prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(session).digest('hex'),'metric-staff',Date.now()+3600000).run();
  async function visit(address,expectedHit,{handoff,signedIn=false,replay=false,referrer=production+'/',slowTag=false,hitPath='/'}={}) {
    const context=await browser.newContext({serviceWorkers:'block',reducedMotion:'reduce'});
    let releaseTag;
    const tagDelay=new Promise(resolve=>{releaseTag=resolve;});
    try {
      const otherHosts=[],tags=[],clarityReferrers=[];
      let privateObservations=0;
      await context.exposeBinding('privateFieldsObserved',()=>{privateObservations++;});
      context.setDefaultTimeout(10_000);
      if(signedIn) await context.addCookies([{name:'__Host-criterion_session',value:session,url:production,secure:true,httpOnly:true}]);
      await context.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if(url.href===clarityTag){
          clarityReferrers.push(await route.request().headerValue('referer'));
          return route.fulfill({contentType:'application/javascript',body:'/* offline Clarity test */'});
        }
        if (url.origin==='https://mc.yandex.ru' && url.pathname==='/metrika/tag.js') {
          tags.push(url.href);
          if(slowTag)await tagDelay;
          return route.fulfill({contentType:'application/javascript',body:script});
        }
        // Keep the address bar on the test origin, including across authentication redirects.
        // Only the local temporary Next server handles requests for any simulated site.
        if ([production,stage,app.origin].includes(url.origin)) {
          if(url.searchParams.has('screen'))releaseTag();
          const cookie=await route.request().headerValue('cookie');
          const response=await route.fetch({url:app.origin+url.pathname+url.search,maxRedirects:0,headers:cookie?{cookie}:undefined});
          try {
            // Browser redirects can bypass Playwright's routing. Start a fresh routed
            // navigation instead of ever allowing a redirect to the public site.
            const target=response.headers().location;
            if(response.status()>=300&&response.status()<400&&target){
              const destination=new URL(target,url);assert.ok([production,stage,app.origin].includes(destination.origin));
              return await route.fulfill({status:200,contentType:'text/html',body:'<script>location.replace('+JSON.stringify(destination.href).replaceAll('<','\\u003c')+')</script>'});
            }
            return await route.fulfill({response});
          } finally {await response.dispose();}
        }
        otherHosts.push(url.origin+url.pathname);
        return route.abort();
      });
      const page=await context.newPage();page.on('pageerror',error=>console.log('PAGE ERROR',error.message));
      const admin=new URL(address).pathname==='/admin';
      const navigation=await page.goto(address,{referer:referrer,waitUntil:slowTag?'domcontentloaded':admin?'load':'networkidle'});
      const policy = navigation.headers()['content-security-policy'] || '';
      if(signedIn || ['/auth','/admin','/documents'].includes(new URL(page.url()).pathname) || new URL(address).searchParams.has('screen')){
        assert.match(policy,/script-src 'self' 'nonce-/);
        assert.ok(!policy.includes('yandex'));
        assert.ok(!policy.includes('clarity.ms'));
        assert.match(policy,/connect-src 'self'/);
      }
      if(admin) await page.getByRole('navigation',{name:'Разделы управления'}).waitFor();
      if(signedIn) assert.equal(new URL(page.url()).pathname,new URL(address).pathname,'private page must render without redirecting to sign in');
      if(expectedHit && !slowTag) {
        await page.waitForFunction(()=>window.metricCalls?.some(call=>call[1]==='hit'));
        const calls=await page.evaluate(()=>window.metricCalls);
        assert.ok(tags.length>=1&&tags.length<=2,address);
        assert.ok(!tags[0].includes(marker));
        const initial=calls.filter(call=>call[1]==='init');
        assert.equal(initial.length,1,address);
        assert.equal(initial[0][0],counterId);
        assert.equal(initial[0][2].defer,true);
        assert.equal(initial[0][2].webvisor,replay,address);
        assert.equal(initial[0][2].clickmap,replay,address);
        assert.equal(initial[0][2].referrer,new URL(referrer).origin+'/','init must override the default document.referrer');
        const hits=calls.filter(call=>call[1]==='hit');
        assert.equal(hits.length,1,address);
        assert.equal(hits[0][0],counterId);
        assert.equal(hits[0][2],production+hitPath);
        assert.equal(hits[0][3]?.referer,new URL(referrer).origin+'/','hit must override the default document.referrer');
        assert.ok(!JSON.stringify(calls).includes(marker),'no private referrer or document identifiers');
        assert.ok(!JSON.stringify(calls).includes('_ym_debug'),'no debug parameters in page views');
      } else if(!slowTag) {
        assert.deepEqual(tags,[],address);
      }
      if(handoff) {
        await page.locator('script[src^="https://mc.yandex.ru/metrika/tag.js"]').waitFor({state:'attached'});
        await page.getByRole('button',{name:'Разберусь самостоятельно',exact:true}).click();
        await page.evaluate(()=>{window.wasTheLanding=true});
        const actions={
          auth: ['Вход / Регистрация','main','dialog input[type="email"]'],
          new: ['Создать договор','main','[role="dialog"] input'],
          settings: ['Аккаунт','aside','.settings-page'],
          example: ['Посмотреть пример','main','.document-workspace'],
          documents: ['Мои документы','aside','input[type="email"]'],
        };
        const [name,section,selector]=actions[handoff];
        await page.locator(section).getByRole(handoff==='documents'?'link':'button',{name,exact:true}).click();
        await page.waitForURL(url=>handoff==='documents'?url.pathname==='/auth':url.searchParams.get('screen')===handoff);
        await page.locator(selector).first().waitFor();
        await page.waitForLoadState('networkidle');
        assert.equal(await page.evaluate(()=>window.wasTheLanding),undefined,'handoff must replace the document');
        assert.equal(await page.evaluate(()=>typeof window.ym),'undefined','no provider in the private document');
        assert.equal(await page.evaluate(()=>typeof window.clarity),'undefined','no Clarity in the private document');
        assert.equal(await page.locator('script[src*="mc.yandex"]').count(),0);
        if(handoff==='auth'){
          await page.locator(selector).first().fill(marker);
          await page.getByRole('button',{name:'Закрыть вход и регистрацию'}).click();
          assert.equal(await page.evaluate(()=>typeof window.ym),'undefined','closing a private form cannot start tracking');
        }
        assert.equal(tags.length,1,'only the public document may load the SDK');
      }
      assert.equal(privateObservations,0,'a recorder observed a form');
      assert.deepEqual(clarityReferrers,expectedHit&&address===production+'/'?[null]:[],address);
      assert.deepEqual(otherHosts,[],address);
    } finally {
      releaseTag();
      // Navigation can cancel a prefetched chunk while the local proxy is answering it.
      await context.unrouteAll({behavior:'ignoreErrors'});
      await context.close();
    }
  }

  for(const handoff of ['auth','new','settings','example','documents']) await visit(production+'/',true,{handoff,replay:true});
  await visit(production+'/',true,{handoff:'auth',slowTag:true});
  await visit(production+'/?_ym_debug=2',true,{replay:true});
  await visit(production+'/',false,{referrer:testReferrer});
  await visit(production+'/?utm_source='+marker,false);
  for(const path of ['/auth','/auth#action=reset&token='+marker,'/auth#action=verify&token='+marker,
    '/?screen=auth','/?screen=new','/?document='+marker,'/?unknown='+marker,'/#reset='+marker,
    '/?document='+marker+'&payment=success','/?document='+marker+'&payment=fail'])
    await visit(production+path,false);
  for(const path of ['/','/documents','/admin']) await visit(production+path,false,{signedIn:true});
  await visit(stage+'/',false);
  await visit(app.origin+'/',false);
  console.log('Analytics checks passed: public replay, canonical hits, Clarity only on a clean landing, independent private documents, delayed SDK, no third-party SDK on private pages, staging excluded. Both SDKs were mocked.');
} finally {
  await browser?.close();
  await app.dispose();
}
