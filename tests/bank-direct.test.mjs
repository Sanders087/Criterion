import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { directBankFetch } from '../lib/bank-direct.mjs';
import { bankConfig, checkoutConfig, paymentUrl } from '../lib/criterion/tbank.ts';
const env = {TBANK_TERMINAL_KEY:'12345678',TBANK_PASSWORD:'test-only',TBANK_MODE:'live',TBANK_ENABLED:'true',TBANK_PUBLIC_URL:'https://criterion.andreyvitko.com/',TBANK_RECEIPT_MODE:'external',TBANK_GATEWAY_URL:'https://srv678677.hstgr.cloud/criterion-tbank-live/',TBANK_GATEWAY_SECRET:'a'.repeat(64),TBANK_NOTIFICATION_URL:'https://srv678677.hstgr.cloud/criterion-tbank-live/notification'};
test('direct mode preserves old configuration but routes bank and callbacks directly', () => {
  const direct=checkoutConfig({...env,TBANK_TRANSPORT:'direct'});
  assert.equal(direct.gatewayUrl,undefined);
  assert.equal(direct.notificationUrl,'https://criterion.andreyvitko.com/api/payments/tbank/notification');
  assert.equal(checkoutConfig(env).notificationUrl,env.TBANK_NOTIFICATION_URL);
  assert.equal(bankConfig(env).gatewayUrl,env.TBANK_GATEWAY_URL);
  assert.throws(()=>bankConfig({...env,TBANK_TRANSPORT:'typo'}));
});
test('direct destination is restricted to bank methods on HTTPS',async()=>{
  for(const url of ['http://securepay.tinkoff.ru/v2/Init','https://example.com/v2/Init','https://securepay.tinkoff.ru/v2/Init?redirect=1','https://user@securepay.tinkoff.ru/v2/Init','https://securepay.tinkoff.ru/other']) await assert.rejects(directBankFetch(url,{method:'POST'},()=>{throw new Error('must not send')}),/Invalid direct bank destination/);
});
function mockRequest(status,body,inspect=()=>{}) {
  return (url,options,callback)=>{
    inspect(url,options);
    const req=new EventEmitter();
    req.destroy=error=>req.emit('error',error);
    req.end=sent=>queueMicrotask(()=>{ const res=new EventEmitter();res.statusCode=status;callback(res);res.emit('data',Buffer.from(body));res.emit('end'); });
    return req;
  };
}
test('bank TLS validates certificates and preserves cancellation signal',async()=>{
  const signal=AbortSignal.timeout(1000);
  const response=await directBankFetch('https://securepay.tinkoff.ru/v2/CheckOrder',{method:'POST',body:'{}',signal},mockRequest(200,'{"Success":true}',(url,options)=>{
    assert.equal(options.rejectUnauthorized,true);
    assert.equal(options.agent.options.rejectUnauthorized,true);
    assert.ok(options.agent.options.ca.length>3);
    assert.equal(options.signal,signal);
  }));
  assert.deepEqual(await response.json(),{Success:true});
});
test('redirects are not followed and oversized responses fail',async()=>{
  const init={method:'POST',body:'{}'};
  const response=await directBankFetch('https://securepay.tinkoff.ru/v2/Init',init,mockRequest(302,''));
  assert.equal(response.status,302);
  await assert.rejects(directBankFetch('https://securepay.tinkoff.ru/v2/Init',init,mockRequest(200,'x'.repeat(1048577))),/too large/);
});

test('documented bank checkout host is accepted without allowing lookalikes',()=>{
  assert.equal(paymentUrl('https://securepayments.tinkoff.ru/test-order'),'https://securepayments.tinkoff.ru/test-order');
  assert.equal(paymentUrl('https://pay.linksecurepayment.com/test-order'),'https://pay.linksecurepayment.com/test-order');
  assert.equal(paymentUrl('https://pay.linksecurepayment.com.evil.example/test-order'),null);
  for(const url of ['http://securepayments.tinkoff.ru/test-order','https://securepayments.tinkoff.ru.evil.example/test-order','https://securepayments.tinkoff.ru@evil.example/test-order','https://evil.example@securepayments.tinkoff.ru/test-order']) assert.equal(paymentUrl(url),null);
});
