import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {accepted,account,app,bank,checks,checkout,command,db,denied,documentOwner,guestPath,hash,invalid,job,
  json,letters,login,notify,one,publish,report,request,session,simulate,staffPath,unexpected,until,visible,wordHash} from './delivery-fixture.mjs';

try{
  const admin=session('admin'),support=session('support'),reviewer=session('reviewer'),other=session('other');
  const status=async(o,who=admin)=>{
    const state=await json(staffPath(o),who);
    assert.ok(Number.isSafeInteger(state.version));
    assert.doesNotMatch(JSON.stringify(state),/PRIVATE_|@example\.test|word\/document\.xml|%PDF|provider_id|credential_hash/);
    return state;
  };
  const act=(o,body,expected=200,who=admin,headers={})=>request(staffPath(o),who,body,expected,headers);
  const wait=(o,state,kind='contract')=>until(()=>job(o,kind)?.state===state,kind+' '+state);
  const crossSite={origin:'https://outside.test'};
  const corrected='customer@example.test',wrong='custmoer@example.test';

  // An old link can settle while support is checking a typo. Hold both the
  // document mail and the automatic claim at login or workspace refresh.
  const first=await checkout(wrong);
  const change=report(corrected);
  await request(guestPath(first),other,change,denied);
  await request(guestPath(first),first.guest,change,403,crossSite);
  await request(guestPath(first),first.guest,{...change,confirmed:false},invalid);
  await request(guestPath(first),first.guest,report('invalid'),invalid);
  for(const who of ['',first.guest,other,reviewer])await request(staffPath(first),who,undefined,denied);
  const initial=await status(first);
  assert.equal(initial.held,false);
  const direct=command(initial,'correct',{email:corrected});
  await act(first,direct,invalid);
  await act(first,command(initial,'hold'),403,support);
  await act(first,command(initial,'hold'),403,admin,crossSite);
  assert.equal((await status(first)).version,initial.version);
  const submitted=await json(guestPath(first),first.guest,change);
  assert.deepEqual(submitted,{held:true,orderId:first.id});
  assert.deepEqual(await json(guestPath(first),first.guest,change),submitted);
  assert.equal((await status(first,support)).held,true);
  await notify(first);
  await notify(first);
  const pending=await status(first);
  assert.ok(pending.held&&pending.correctionRequested);
  assert.equal(pending.contract.attempts,0);
  assert.equal(pending.documentRevision,0);
  assert.equal(pending.verification,'matched');
  assert.equal(job(first).state,'pending');
  assert.equal(letters(wrong).length,0);
  const old=await login(wrong);
  assert.equal(await visible(first,old),false);
  assert.equal(documentOwner(first),first.owner);
  await request('/api/documents/'+first.doc,old,undefined,denied);
  const oldIdentity=account(wrong);
  const required=command(await status(first),'correct',{email:corrected});
  await act(first,required,409); // no proof of ownership of the new mailbox yet
  const buyer=await login(corrected);
  const target=account(corrected);
  assert.ok(target.email_verified_at);
  assert.equal(await visible(first,buyer),false);
  const eligible=await status(first);
  assert.equal(eligible.canCorrect,true);
  await act(first,command(eligible,'correct',{email:'other@example.test'}),409);
  await act(first,command(eligible,'correct',{email:'admin@example.test'}),409);
  await act(first,command(eligible,'correct',{email:corrected,reason:wrong}),invalid);
  await act(first,command(eligible,'correct',{email:corrected,confirmed:false}),invalid);
  const correction=command(eligible,'correct',{email:corrected});
  await act(first,correction,403,support);
  await act(first,correction);
  const fixed=await status(first);
  assert.equal(fixed.held,true);
  assert.equal(fixed.canResume,true);
  assert.equal(fixed.canCorrect,false);
  assert.ok(fixed.history.length);
  assert.equal(job(first).attempts,0);
  await act(first,command(eligible,'resume'),409);
  await act(first,command(fixed,'resume'));
  await wait(first,'accepted');
  assert.equal(await visible(first,buyer),true);
  assert.equal(await visible(first,old),false);
  assert.equal(documentOwner(first),target.id);
  assert.equal(one('SELECT owner FROM payment_orders WHERE id=?',first.id).owner,target.id);
  assert.deepEqual(account(wrong),oldIdentity);
  assert.deepEqual(account(corrected),target);
  await request(guestPath(first),first.guest,report('other@example.test'),[...denied,409]);
  await notify(first);
  assert.equal(letters(corrected).length,1);
  assert.equal(wordHash(letters(corrected)[0]),first.sha256);
  assert.equal(letters(wrong).length,0);
  assert.equal((await status(first)).contract.canRetry,false);
  await act(first,command(await status(first),'retry_contract'),invalid);

  // A definite rejection leaves an immutable attachment. Hold and release
  // do not revive failed jobs. Concurrent repeats issue one logical delivery.
  const rejected=await checkout('declined@example.test','video');
  simulate('reject');
  await notify(rejected);
  await wait(rejected,'failed');
  const failed=await status(rejected);
  assert.equal(failed.contract.canRetry,true);
  assert.equal(failed.contract.uncertain,false);
  assert.equal(failed.contract.error,'MAIL_PROVIDER_REJECTED');
  await act(rejected,command(failed,'hold'));
  const paused=await status(rejected);
  assert.ok(paused.held&&!paused.contract.canRetry);
  await act(rejected,command(paused,'retry_contract'),invalid);
  await act(rejected,command(paused,'resume'));
  assert.equal(letters(rejected.email).length,1);
  assert.equal(job(rejected).state,'failed');
  db.prepare("UPDATE documents SET body=replace(body,'PRIVATE_PAID_VERSION','PRIVATE_LATER_EDIT') WHERE id=?")
    .bind(rejected.doc).run();
  const retry=command(await status(rejected),'retry_contract');
  await Promise.all([act(rejected,retry),act(rejected,retry,[200,409])]);
  await wait(rejected,'accepted');
  const attempts=letters(rejected.email);
  assert.equal(attempts.length,2);
  assert.ok(attempts.every(m=>wordHash(m)===rejected.sha256));
  assert.equal(new Set(attempts.map(m=>m.key).filter(key=>accepted.has(key))).size,1);

  // A retry after review uses the exact released Word/PDF pair, without
  // regenerating the stamp, charging again, or issuing a second revision.
  simulate('reject');
  const archive=await publish(rejected,reviewer);
  await wait(rejected,'failed','issue');
  const failedPair=await status(rejected);
  assert.equal(failedPair.issue.number,1);
  assert.ok(failedPair.issue.canRetry&&!failedPair.issue.uncertain);
  await act(rejected,command(failedPair,'hold'));
  const pairPaused=await status(rejected);
  assert.ok(pairPaused.held&&!pairPaused.issue.canRetry);
  await act(rejected,command(pairPaused,'retry_issue'),invalid);
  await act(rejected,command(pairPaused,'resume'));
  assert.equal(letters(rejected.email,2).length,1);
  const retryIssue=command(await status(rejected),'retry_issue');
  await act(rejected,retryIssue,403,reviewer);
  await act(rejected,retryIssue);
  await wait(rejected,'accepted','issue');
  const pairs=letters(rejected.email,2);
  assert.equal(pairs.length,2);
  for(const pair of pairs){
    const digests=pair.attachments.map(f=>hash(Buffer.from(f.content,'base64')));
    assert.deepEqual(digests.sort(),[archive.docx_hash,archive.pdf_hash].sort());
  }
  assert.equal(one('SELECT count(*) AS n FROM review_issues WHERE order_id=?',rejected.id).n,1);
  assert.equal((await status(rejected)).issue.canRetry,false);
  await act(rejected,command(await status(rejected),'retry_issue'),invalid);

  // Both of these provider replies disappear. Only the first provider call
  // actually accepted the message. An explicit reconciliation is required.
  for(const outcome of ['lost','timeout']){
    const o=await checkout(outcome+'@example.test');
    simulate(outcome);
    await notify(o);
    await until(()=>job(o)?.last_error==='MAIL_OUTCOME_UNKNOWN','indeterminate provider result');
    const unresolved=await status(o);
    assert.ok(unresolved.contract.uncertain&&unresolved.contract.canDismiss);
    for(const action of ['retry_contract','dismiss_contract']){
      await act(o,command(unresolved,action),invalid);
    }
    const delivered=outcome==='lost';
    const action=delivered?'dismiss_contract':'retry_contract';
    const resolve=command(unresolved,action,{providerChecked:true});
    await act(o,resolve);
    await act(o,resolve,[200,409]);
    if(!delivered)await wait(o,'accepted');
    await notify(o);
    const resolved=await status(o);
    assert.ok(!resolved.contract.canDismiss&&!resolved.contract.canRetry&&!resolved.contract.uncertain);
    assert.equal(letters(o.email).length,delivered?1:2);
    assert.ok(letters(o.email).every(m=>wordHash(m)===o.sha256));
    assert.equal(new Set(letters(o.email).map(m=>m.key).filter(key=>accepted.has(key))).size,1);
  }

  // A change of mailbox must not redirect a signed result that the reviewer
  // approved for the old address. Its original files remain in the new account.
  const signed=await checkout('old-pair@example.test','video');
  await notify(signed);
  await wait(signed,'accepted');
  simulate('reject');
  const original=await publish(signed,reviewer);
  await wait(signed,'failed','issue');
  await request(guestPath(signed),signed.guest,report(corrected));
  const held=await status(signed);
  assert.ok(held.held&&held.canCorrect);
  await act(signed,command(held,'retry_issue'),invalid);
  await act(signed,command(held,'correct',{email:corrected}));
  await act(signed,command(await status(signed),'resume'));
  assert.ok(await visible(signed,buyer));
  const current=await status(signed);
  assert.equal(current.issue.canRetry,false);
  await act(signed,command(current,'retry_issue'),invalid);
  assert.equal(one('SELECT recipient FROM review_approvals WHERE order_id=? AND number=1',signed.id).recipient,signed.email);
  for(const [format,digest] of [['word',original.docx_hash],['pdf',original.pdf_hash]]){
    const res=await request('/api/service-orders/'+signed.id+'/issues/1/'+format,buyer);
    assert.equal(hash(Buffer.from(await res.arrayBuffer())),digest);
  }
  assert.equal(letters(signed.email,2).length,1);
  assert.equal(letters(corrected,2).length,0);

  // Refunds and test orders must never be recoverable through delivery support.
  const refunded=await checkout('refunded@example.test');
  simulate('reject');
  await notify(refunded);
  await wait(refunded,'failed');
  const stale=command(await status(refunded),'retry_contract');
  await notify(refunded,'REFUNDED');
  await act(refunded,stale,[404,409]);
  await request(guestPath(refunded),refunded.guest,report(corrected),[...denied,409]);
  assert.equal(letters(refunded.email).length,1);
  const test=await json('/api/admin/test-orders',admin,{requestId:randomUUID(),ownerId:'other',packageId:'contract'},201);
  await act({id:test.orderId},command({version:0},'retry_contract'),[404,409]);
  assert.equal(letters('other@example.test').length,0);
  assert.equal(letters(wrong).length,0);
  assert.equal(letters(corrected).length,1);
  assert.equal(letters(corrected,2).length,0);
  // A later rejection cannot disprove earlier acceptance after a lost response.
  const mixed=await checkout('mixed@example.test');
  simulate('lost');
  await notify(mixed);
  await until(()=>job(mixed)?.last_error==='MAIL_OUTCOME_UNKNOWN','initial ambiguous response');
  await act(mixed,command(await status(mixed),'hold'));
  db.prepare('UPDATE contract_mail SET next_at=0 WHERE order_id=?').bind(mixed.id).run();
  simulate('reject');
  await act(mixed,command(await status(mixed),'resume'));
  await wait(mixed,'failed');
  const mixedStatus=await status(mixed);
  assert.equal(mixedStatus.contract.uncertain,true);
  await act(mixed,command(mixedStatus,'retry_contract'),invalid);
  await act(mixed,command(mixedStatus,'dismiss_contract',{providerChecked:true}));
  assert.equal(letters(mixed.email).length,2);
  assert.equal(letters(mixed.email)[0].key,letters(mixed.email)[1].key);

  // Refunds revoke delivery without blocking a legitimate claim to the history.
  const history=await checkout('wrong-history@example.test','video');
  await request(guestPath(history),history.guest,report(corrected));
  await notify(history);
  await request('/api/service-orders/'+history.id+'/review',history.guest,{requestId:randomUUID(),number:1,revision:0});
  await request('/api/service-orders/'+history.id+'/messages',history.guest,{requestId:randomUUID(),text:'Вопрос до возврата'});
  await notify(history,'REFUNDED');
  assert.equal(job(history).state,'cancelled');
  await act(history,command(await status(history),'correct',{email:corrected}));
  await act(history,command(await status(history),'resume'));
  await json('/api/workspace',buyer);
  assert.equal(documentOwner(history),target.id);
  const thread=await json('/api/service-orders/'+history.id+'/messages',buyer);
  assert.ok(thread.items.some(m=>m.text==='Вопрос до возврата'));
  await request('/api/documents/'+history.doc+'/export?format=docx',buyer,undefined,402);
  assert.equal(letters(corrected).length,1);
  assert.equal(letters(history.email).length,0);
  assert.equal(bank.size,8);
  assert.deepEqual(unexpected,[]);
  console.log('Delivery support passed:',checks,'HTTP checks for typo holds, ownership, staff access, retries, uncertain outcomes, immutable files and refunds. Mock providers only.');
}finally{
  await app.dispose();
}
