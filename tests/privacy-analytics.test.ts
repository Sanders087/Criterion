import test from 'node:test';
import assert from 'node:assert/strict';
import {recordServerGoal} from '../lib/server/metrika-goals.ts';
import {cleanLanding, cleanReferrer, publicOrigin} from '../lib/criterion/landing-policy.ts';

const config={AUTH_PUBLIC_URL:publicOrigin,METRIKA_MEASUREMENT_TOKEN:'synthetic-token'};
const client='1729011712345678901';

test('No URL parameters, fragments or private referrers on the SDK entry page',()=>{
  assert.ok(cleanLanding(new URL(publicOrigin)));
  assert.ok(cleanLanding(new URL(publicOrigin+'/?_ym_debug=2')));
  for (const path of ['/?_ym_debug=2&_ym_debug=1','/?utm_source=abc','/?screen=new',
    '/?payment=success','/auth#action=reset','/#action=verify','/documents','/admin']) {
    assert.equal(cleanLanding(new URL(publicOrigin+path)), false);
  }
  for (const referrer of ['invalid',publicOrigin+'/auth',publicOrigin+'/?document=fixture','file:///']) {
    assert.equal(cleanReferrer(referrer),false);
  }
});

test('Server goals are allowlisted, bounded and cannot forward browser fields', async()=>{
  let calls=0;
  const received:Parameters<typeof fetch>[]=[];
  const send:typeof fetch=async (...args)=>{
    calls++;
    received.push(args);
    return new Response('ok');
  };
  function check([target,init]:Parameters<typeof fetch>) {
    assert.equal(target,'https://mc.yandex.ru/collect');
    assert.equal(init?.redirect,'error');
    assert.equal(init?.credentials,'omit');
    assert.ok(init?.signal);
    const body=init?.body as URLSearchParams;
    assert.deepEqual([...body.keys()].sort(),['cid','dl','ea','et','ms','t','tid']);
    assert.equal(body.get('dl'),publicOrigin+'/');
    assert.equal(body.get('cid'),client);
    assert.equal(body.get('ea'),'contract_created');
  }
  await recordServerGoal('payment_success' as never,client,config,send);
  await recordServerGoal('contract_created',client,{...config,AUTH_PUBLIC_URL:'https://stage.test'},send);
  await recordServerGoal('contract_created',client,{...config,METRIKA_MEASUREMENT_TOKEN:''},send);
  for(const value of [undefined,'','0','abc','test@example.test',client+';additional=1']) {
    await recordServerGoal('registration_complete',value,config,send);
  }
  assert.equal(calls,0);
  await recordServerGoal('contract_created',client,config,send);
  assert.equal(calls,1);
  check(received[0]);
  await recordServerGoal('contract_created',client,config,async()=>{calls++;throw Error('offline')});
  assert.equal(calls,2);
});
