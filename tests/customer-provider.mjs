import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bindingsGoogle, calendarFake } from './google-fixture.mjs';

// Only external providers are simulated. The guest, document, payment, mail
// outbox, sessions and review all go through the application and its SQLite DB.
const reviewer='andrey', reviewerEmail='andrey@example.test';
const terminal='fixtureDEMO', password='synthetic-customer-checkout';
const bankOrigin='https://securepay.tinkoff.ru';
const notifyPath='/api/payments/tbank/notification';
const marker='office-team@example.test';
const message='Нужен договор оказания услуг по обслуживанию офиса. Цена 12 000 рублей. Оплата после подписания акта. Почта для актов '+marker+'. Остальные данные оставьте для заполнения.';
const instruction='Замените «12 000 рублей» на «14 000 рублей»';
const reply='Можно подготовить черновик договора обслуживания офиса.';
const json=(value,status=200)=>({status,body:JSON.stringify(value),headers:{'content-type':'application/json'}});
function sign(data){
  const entries=Object.entries({...data,Password:password}).filter(([key,value])=>
    key!=='Token' && ['string','boolean','number'].includes(typeof value));
  return createHash('sha256').update(entries.sort(([a],[b])=>a.localeCompare(b,'en'))
    .map(([,value])=>String(value)).join('')).digest('hex');
}
function detector(texts){
  const spans=[];
  texts.forEach((text,textIndex)=>{
    for(let start=text.indexOf(marker); start!==-1; start=text.indexOf(marker,start+marker.length))
      spans.push({textIndex,start,end:start+marker.length,entityType:'EMAIL'});
  });
  return {profile:'ru-contract-v2',offsetUnit:'utf16',spans};
}
function model(input){
  if(input.allowedFields)return {ready:true,reply,facts:{subject:'Обслуживание офиса',price:'12 000 рублей',payment:'После подписания акта'}};
  if(input.sections)return {issues:[{id:'review',severity:'info',title:'Проверка условий',detail:'Уточните реквизиты сторон.'}]};
  assert.ok(input.expectedSections);
  if(input.requestedChange){
    assert.equal(input.requestedChange,instruction);
    return {sections:input.expectedSections.map(s=>s.id==='price'
      ?{...s,content:s.content.replace('12 000 рублей','14 000 рублей')}:s),issues:[]};
  }
  const contact=input.messages.find(m=>m.role==='user').text.match(/\[\[CRITERION_PII_[a-f0-9]+_EMAIL_\d+\]\]/)?.[0];
  assert.ok(contact,'Missing masked email in interview history');
  const contents={
    parties:'Исполнитель и Заказчик заключили настоящий договор.',
    subject:'1.1. Обслуживание офиса.',
    dutiesA:'2.1. Исполнитель оказывает услуги и отправляет акт.',
    dutiesB:'3.1. Заказчик принимает услуги по акту.',
    payment:'4.1. Оплата производится после подписания акта.',
    price:'5.1. Стоимость услуг составляет 12 000 рублей.',
    liability:'6.1. Стороны отвечают за исполнение обязательств.',
    other:'7.1. Изменения оформляются в письменном виде.',
    details:'Почта для направления актов: '+contact,
  };
  return {sections:input.expectedSections.map(s=>({...s,content:contents[s.id]})),issues:[]};
}

export function customerProvider(origin='https://criterion.test'){
  const google=calendarFake(), mail=[], bank=new Map(), inits=new Map(), aiCalls=[];
  const bindings={
    ...bindingsGoogle, AUTH_PUBLIC_URL:origin,EMAIL_FROM:'Criterion <fixture@example.test>',RESEND_API_KEY:'synthetic-mail-key',
    OPENAI_API_KEY:'synthetic-model-key',PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',
    PII_ANALYZER_TOKEN:'fixture-only-local-analysis-0000000000',
    // Unset transport + no gateway uses the intercepted fetch API. Selecting
    // 'direct' explicitly would hit the native TCP guard instead of the fixture.
    TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:password,TBANK_PUBLIC_URL:origin,
    TBANK_RECEIPT_MODE:'bank',TBANK_TAXATION:'usn_income',TBANK_TAX:'none',TBANK_PAYMENT_METHOD:'full_payment',
    TBANK_PAYMENT_OBJECT:'intellectual_activity',
    CRITERION_REVIEW_MARK_BASE64:readFileSync(new URL('./fixtures/review-test.png',import.meta.url),'base64'),
    CRITERION_ADMIN_IDS:reviewer,CRITERION_SERVICES_ENABLED:'true',CRITERION_ORDER_OPERATORS:reviewer,CRITERION_REVIEWER_ID:reviewer,
    CRITERION_SIGNATURE_TERMS:'Тестовая подпись.',CRITERION_VIDEO_TERMS:'Тестовое видео.',
    CRITERION_CONSULTATION_TERMS:'Тестовая консультация.',
  };
  function payment(method,data){
    assert.equal(data.TerminalKey,terminal);
    assert.equal(data.Token,sign(data));
    if(method==='Init'){
      assert.equal(data.NotificationURL,origin+notifyPath);
      assert.equal(data.Receipt.Items[0].Amount,data.Amount);
      assert.ok([19900,99900,399900].includes(data.Amount));
      assert.ok(!bank.has(data.OrderId),'Duplicate Init');
      const row={TerminalKey:terminal,OrderId:data.OrderId,PaymentId:String(1000+bank.size),
        Amount:data.Amount,Success:true,ErrorCode:'0',Status:'NEW',PaymentURL:bankOrigin+'/'+data.OrderId};
      bank.set(data.OrderId,row);
      inits.set(data.OrderId,data);
      return row;
    }
    if(method==='CheckOrder')return bank.has(data.OrderId)
      ?{TerminalKey:terminal,Success:true,ErrorCode:'0',OrderId:data.OrderId,Payments:[bank.get(data.OrderId)]}
      :{Success:false,ErrorCode:'335'};
    assert.ok(['GetState','Cancel'].includes(method));
    const row=[...bank.values()].find(p=>p.PaymentId===data.PaymentId);
    assert.ok(row);
    if(method==='Cancel'){
      assert.equal(row.Status,'NEW');
      row.Status='CANCELED';
    }
    return row;
  }
  async function notify(app,orderId,status){
    const row=bank.get(orderId);
    assert.ok(row);
    const notice={...row,Status:status};
    delete notice.PaymentURL;
    notice.Token=sign(notice);
    const response=await app.dispatchFetch(origin+notifyPath,{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify(notice)});
    assert.equal(response.status,200);
    assert.equal(await response.text(),'OK');
  }
  return {
    bindings,google,mail,bank,inits,aiCalls,reviewer,reviewerEmail,marker,message,instruction,reply,notify,
    async confirm(app,orderId){
      const row=bank.get(orderId);
      assert.ok(['NEW','CONFIRMED'].includes(row?.Status));
      row.Status='CONFIRMED';
      await notify(app,orderId,row.Status);
    },
    dispatch(req){
      const url=new URL(req.url);
      if(['https://www.googleapis.com','https://oauth2.googleapis.com'].includes(url.origin))return google.dispatch(req);
      assert.equal(req.method,'POST');
      const data=JSON.parse(req.body);
      if(req.url===bindings.PII_ANALYZER_URL)return json(detector(data.texts));
      if(req.url==='https://api.openai.com/v1/chat/completions'){
        assert.ok(!req.body.includes(marker),'Unmasked email reached mock model');
        const input=JSON.parse(data.messages[1].content);
        aiCalls.push(input.allowedFields?'interview':input.sections?'review':input.candidateDraft?'audit':input.requestedChange?'revise':'generate');
        return json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(model(input))}}]});
      }
      if(req.url==='https://api.resend.com/emails'){
        const providerId=randomUUID();
        mail.push({...data,key:req.headers['idempotency-key'],providerId});
        return json({id:providerId});
      }
      if(url.origin===bankOrigin&&url.pathname.startsWith('/v2/'))return json(payment(url.pathname.slice(4),data));
      throw new Error('Unmocked outbound request: '+url.origin+url.pathname);
    },
  };
}
