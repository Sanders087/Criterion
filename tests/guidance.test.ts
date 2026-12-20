import test from 'node:test';
import assert from 'node:assert/strict';
import {nextGuidance,type GuidanceContext} from '../lib/criterion/guidance.ts';
import {makeContract,demoContract,type Contract} from '../lib/criterion/domain.ts';
import type {ServiceOrder} from '../lib/criterion/packages.ts';

const context=(changes:Partial<GuidanceContext>={}):GuidanceContext=>({view:'document',doc:makeContract('services','ai'),editing:false,previewing:false,formStep:0,userSignedIn:true,...changes});
const paidDoc=()=>({...demoContract(),id:'paid-fixture',billing:{state:'paid',locked:false,price:19900,aiRemaining:2}});
test('Opening creation explains contract kinds instead of guiding the underlying page',()=>{
  for(const view of ['home','document','settings']){
    const guide=nextGuidance(context({view,choosingKind:true,userSignedIn:false}));
    assert.equal(guide?.target,'[data-guide="contract-kind"]');
    assert.match(guide!.body,/Другая договорённость/);
  }
});
const consultation=():ServiceOrder=>({id:'fixture',documentId:'paid-fixture',paymentStatus:'CONFIRMED',paid:true,snapshot:{id:'consultation',name:'Договор с персональной консультацией',amount:399900,signature:true,video:false,consultationMinutes:60,contents:[],terms:[]},signatureReady:false,videoFileReady:false,videoUrl:null,consultationAt:'2026-12-10T12:00:00Z',timezone:'Europe/Moscow',meetingUrl:null,consultationStatus:'offered',complete:false,version:0});

test('Home offers creation without assuming authentication; unrelated views stay quiet',()=>{
  const c=context({view:'home',doc:null,userSignedIn:false});
  assert.equal(nextGuidance(c)?.target,'[data-guide="new-contract"]');
  assert.match(nextGuidance(c)!.body,/без регистрации/);
  assert.match(nextGuidance(c)!.body,/почту/);
  assert.equal(nextGuidance({...c,view:'documents',userSignedIn:true})?.target,'[data-guide="new-contract"]');
  for(const view of ['settings','orders','materials'])assert.equal(nextGuidance({...c,view}),null);
});
test('An interview becomes draft guidance only when the document actually becomes ready',()=>{
  const c=context();assert.equal(nextGuidance(c)?.id,'interview-answer');
  c.doc!.stage='ready';assert.equal(nextGuidance(c)?.id,'draft-ready');
  assert.equal(c.doc!.sections.length,0);
});
test('Form pages guide fields first and the actual draft action at the final page',()=>{
  const c=context({doc:makeContract('services','form')});
  for(let i=0;i<3;i++){const guide=nextGuidance({...c,formStep:i});assert.equal(guide?.id,'form-'+i);assert.equal(guide?.target,'[data-guide="form-fields"]');}
  assert.equal(nextGuidance({...c,formStep:3})?.target,'[data-guide="draft-next"]');
});
test('Locked documents follow confirmation, comparison and order confirmation without selecting a price',()=>{
  const doc=paidDoc();doc.billing={state:'unpaid',locked:true,price:19900,aiRemaining:2};
  const c=context({doc});
  assert.equal(nextGuidance(c)?.id,'confirm-conditions');
  assert.equal(nextGuidance({...c,packagePhase:'choose'})?.target,'[data-guide="packages"]');
  assert.equal(nextGuidance({...c,packagePhase:'confirm'})?.target,'[data-guide="order-confirmation"]');
  assert.equal(nextGuidance({...c,editing:true})?.id,'confirm-conditions');
  assert.equal(doc.selectedPackage,undefined);assert.equal(doc.billing.state,'unpaid');
});
test('A saved package restores confirmation and changing it can return to comparison',()=>{
  const doc=paidDoc();doc.billing.state='unpaid';doc.billing.locked=true;doc.selectedPackage='video';
  assert.equal(nextGuidance(context({doc}))?.id,'confirm-order');
  assert.equal(nextGuidance(context({doc,packagePhase:'choose'}))?.id,'choose-package');
});
test('An open payment guides the customer to its status while preserving package comparison',()=>{
  const doc:Contract={...paidDoc(),selectedPackage:'contract',billing:{state:'unpaid',locked:true,price:19900,aiRemaining:2,
    activePayment:{packageId:'video',name:'Видеоразбор',url:null}}};
  const before=structuredClone(doc);
  const c=context({doc,paymentPending:true});
  assert.equal(nextGuidance({...c,packagePhase:'choose'})?.id,'choose-package');
  assert.equal(nextGuidance({...c,packagePhase:'confirm'})?.target,'[data-guide="check-payment"]');
  assert.equal(nextGuidance({...c,paymentPending:false})?.id,'check-payment');
  assert.deepEqual(doc,before);
  delete doc.billing!.activePayment;
  assert.equal(nextGuidance(c)?.id,'check-payment');
  assert.equal(nextGuidance({...c,paymentPending:false})?.id,'confirm-order');
  doc.billing!.checkRequired=true;
  assert.equal(nextGuidance({...c,paymentPending:false})?.id,'check-payment');
  // The bank can confirm the original package after the client selects a new one.
  doc.selectedPackage='video';
  doc.billing={state:'paid',locked:false,price:99900,aiRemaining:2};
  assert.equal(nextGuidance(c)?.id,'review-document');
});
test('Refunded and unauthenticated documents never suggest payment, editing or download',()=>{
  const doc=paidDoc();doc.billing.state='refunded';doc.billing.locked=true;
  assert.equal(nextGuidance(context({doc,editing:true,packagePhase:'confirm'})),null);
  assert.equal(nextGuidance(context({doc:paidDoc(),userSignedIn:false})),null);
  assert.equal(nextGuidance(context({doc:demoContract(),userSignedIn:false}))?.id,'review-document');
  const refreshedOrder=paidDoc();refreshedOrder.stage='final';refreshedOrder.order={...consultation(),paid:false,paymentStatus:'REFUNDED'};
  assert.equal(nextGuidance(context({doc:refreshedOrder})),null);
});
test('Paid review, editing and final stages point at their actual actions; old-version preview is quiet',()=>{
  const doc=paidDoc();
  assert.equal(nextGuidance(context({doc}))?.id,'review-document');
  assert.equal(nextGuidance(context({doc,editing:true}))?.id,'save-edits');
  assert.equal(nextGuidance(context({doc,previewing:true})),null);
  doc.stage='final';assert.equal(nextGuidance(context({doc}))?.id,'download-document');
});
test('Additional services do not displace review; confirmed final orders explain outstanding results',()=>{
  const doc=paidDoc();doc.order=consultation();
  assert.equal(nextGuidance(context({doc}))?.id,'review-document');
  doc.stage='final';assert.equal(nextGuidance(context({doc}))?.id,'consultation-confirm');
  doc.order.consultationStatus='scheduled';assert.equal(nextGuidance(context({doc}))?.id,'order-results');
  doc.order.complete=true;assert.equal(nextGuidance(context({doc}))?.id,'download-document');
});
test('Step identity is stable across documents and guidance never mutates application state',()=>{
  const first=context({doc:paidDoc()}),second=context({doc:paidDoc()});second.doc!.id='another-document';
  const before=structuredClone(first);
  assert.equal(nextGuidance(first)?.id,nextGuidance(second)?.id);
  nextGuidance(first);assert.deepEqual(first,before);
});
