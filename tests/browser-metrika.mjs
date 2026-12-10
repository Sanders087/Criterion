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
const marker='PRIVATE_METRIKA_TEST';
const testReferrer=production+'/documents?source='+marker;
const app=await createTestApp({bindings:{AUTH_PUBLIC_URL:production,CRITERION_ADMIN_IDS:'metric-staff'}});
const script=`
  const queue=window.ym?.a || [];
  window.ym=(...args)=>{ (window.metricCalls ||= []).push(args); };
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
  async function visit(address,expectedHit,{checkModal=false,signedIn=false}={}) {
    const context=await browser.newContext({serviceWorkers:'block',reducedMotion:'reduce'});
    try {
      const otherHosts=[],tags=[];
      context.setDefaultTimeout(10_000);
      if(signedIn) await context.addCookies([{name:'__Host-criterion_session',value:session,url:production,secure:true,httpOnly:true}]);
      await context.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if (url.origin==='https://mc.yandex.ru' && url.pathname==='/metrika/tag.js') {
          tags.push(url.href);
          return route.fulfill({contentType:'application/javascript',body:script});
        }
        // Keep the address bar on the test origin, including across authentication redirects.
        // Only the local temporary Next server handles requests for any simulated site.
        if ([production,stage,app.origin].includes(url.origin)) {
          const cookie=await route.request().headerValue('cookie');
          const response=await route.fetch({url:app.origin+url.pathname+url.search,maxRedirects:0,headers:cookie?{cookie}:undefined});
          try {return await route.fulfill({response});} finally {await response.dispose();}
        }
        otherHosts.push(url.origin+url.pathname);
        return route.abort();
      });
      const page=await context.newPage();
      const admin=new URL(address).pathname==='/admin';
      await page.goto(address,{referer:testReferrer,waitUntil:admin?'load':'networkidle'});
      if(admin) await page.getByRole('navigation',{name:'Разделы управления'}).waitFor();
      if(signedIn) assert.equal(new URL(page.url()).pathname,new URL(address).pathname,'private page must render without redirecting to sign in');
      if(expectedHit) {
        await page.waitForFunction(()=>window.metricCalls?.some(call=>call[1]==='hit'));
        const calls=await page.evaluate(()=>window.metricCalls);
        assert.equal(tags.length,address.includes('?document=')?2:1,address);
        assert.ok(!tags[0].includes(marker));
        const initial=calls.filter(call=>call[1]==='init');
        assert.ok(initial.length>=1,address);
        assert.equal(initial[0][0],counterId);
        assert.equal(initial[0][2].defer,true);
        assert.equal(initial[0][2].referrer,new URL(testReferrer).origin+'/','init must override the default document.referrer');
        const hits=calls.filter(call=>call[1]==='hit');
        assert.equal(hits.length,1,address);
        assert.equal(hits[0][0],counterId);
        assert.ok([production+'/',production+'/analytics/auth',production+'/analytics/documents'].includes(hits[0][2]));
        assert.equal(hits[0][3]?.referer,new URL(testReferrer).origin+'/','hit must override the default document.referrer');
        assert.ok(!JSON.stringify(calls).includes(marker),'no private referrer or document identifiers');
        assert.ok(!JSON.stringify(calls).includes('_ym_debug'),'no debug parameters in page views');
        if(checkModal) {
          await page.getByRole('button',{name:'Разберусь самостоятельно',exact:true}).click();
          await page.getByRole('main').getByRole('button',{name:'Вход / Регистрация',exact:true}).click();
          await page.waitForFunction(()=>window.metricCalls.some(call=>call[0]===114907959 && call[1]==='destruct'));
          await page.getByRole('button',{name:'Закрыть вход и регистрацию'}).click();
          await page.waitForLoadState('networkidle');
          assert.ok(await page.evaluate(()=>window.metricCalls.filter(call=>call[1]==='hit').length)>=2);
        }
      } else {
        assert.deepEqual(tags,[],address);
      }
      assert.deepEqual(otherHosts,[],address);
    } finally {
      await context.unrouteAll({behavior:'wait'});
      await context.close();
    }
  }

  await visit(production+'/',true,{checkModal:true});
  await visit(production+'/?_ym_debug=2',true);
  await visit(production+'/?utm_source='+marker,true);
  for(const path of ['/auth','/?document='+marker,'/?unknown='+marker,'/#reset='+marker])
    await visit(production+path,true);
  for(const path of ['/','/documents','/admin']) await visit(production+path,path!=='/admin',{signedIn:true});
  await visit(stage+'/',false);
  await visit(app.origin+'/',false);
  console.log('Metrika browser checks passed: guest home and debugger, one sanitized view, sanitized private page views and staging excluded. Yandex was mocked.');
} finally {
  await browser?.close();
  await app.dispose();
}
