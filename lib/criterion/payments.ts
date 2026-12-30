import {configuredReviewer} from './admin-access';
import {recordRefund} from './refund-ledger';
import {effectiveBilling} from './refund-access';
import {openOrderReview} from './order-review';
import {freezeCheckout,queuePaidWord,kickContractMail} from './contract-mail';
import {registerCheckout} from './checkout-email';
import { recordServerGoal } from '../server/metrika-goals';
import {rememberMetrikaPayment} from '../metrika-payments.mjs';
import {env} from '../runtime';
import {diagnostic} from '../diagnostics.mjs';
import {SITE_MS} from '../payment-network.mjs';
import {claimPaymentCheck,releasePaymentCheck} from '../payment-reconciliation.mjs';
import {canAttributePurchase,openOrderRetention} from '../metrika-purchases.mjs';
import {and,eq} from 'drizzle-orm';
import {getDb} from '../../db';
import {documents} from '../../db/schema';
import {hasAccess,presentContract} from './billing';
import type {OrderSnapshot,PackageId} from './packages';
import {offerKeyFor} from './admin-settings';
import {attachOrder,quotedPackage} from './service-orders';
import {selectTestPackage} from './test-orders';
import {runtime,HttpError} from './server';
import {digest} from './auth';
import {checkLimit} from './rate-limit';
import {normalizeError} from './app-error';
import {withPaymentOrder,bankConfig,checkoutConfig,bankRequest,initParameters,paymentUrl,PaymentError,bankId,bankAmount,BANK_RANK,FAILED_BANK_STATUSES,successfulBankResponse,definitiveCancelRejection,type BankData} from './tbank';

type Order={id:string;operation_id:string;document_id:string;owner:string;active_document:string|null;amount:number;terminal_key:string;payment_id:string|null;payment_url:string|null;status:string;status_rank:number;created_at:number;checked_at:number;first_missing_at:number;cancel_requested_at:number;package_id:PackageId};
const orderColumns = `id,operation_id,document_id,owner,active_document,amount,terminal_key,payment_id,payment_url,
  status,status_rank,created_at,checked_at,first_missing_at,cancel_requested_at,
  json_extract(package_snapshot,'$.id') AS package_id`;
const database=()=>env.DB!;
const beforeCharge=(status:unknown)=>status==='NEW'||status==='FORM_SHOWED';
export async function ownedDocument(id:string,owner:string){
  const [row]=await getDb().select().from(documents).where(and(eq(documents.id,id),eq(documents.owner,owner)));
  if(!row)throw new HttpError(404,'Документ не найден.');return row;
}
type DocumentRow = Awaited<ReturnType<typeof ownedDocument>>;

export async function presentPaymentDocument(row:DocumentRow, owner:string) {
  if (row.owner !== owner) throw new HttpError(404,'Документ не найден.');
  const state=effectiveBilling(row);
  const document = await attachOrder(presentContract({...row,billingState:state}),owner);
  if(state==='refunded'||state==='refund_pending')return document;
  if(owner.startsWith('guest:')&&document.billing&&database().prepare(`SELECT 1 FROM delivery_controls dc
    JOIN payment_orders p ON p.id=dc.order_id WHERE p.owner=? AND p.active_document=? AND dc.held=1`)
    .bind(owner,row.id).first())document.billing.deliveryHeld=true;
  if (row.isTest) {
    if (document.billing && document.order?.isTest) {
      document.billing.testOrder = {id:document.order.id,status:document.order.paymentStatus,packageId:document.order.snapshot.id};
      document.billing.aiRemaining = 0;
    }
    return document;
  }
  if (!document.billing?.locked) return document;
  const active = database().prepare(`SELECT id AS orderId,json_extract(package_snapshot,'$.id') AS packageId,
    json_extract(package_snapshot,'$.name') AS name,payment_url AS url,status,payment_id,
    (cancel_requested_at<>0 OR EXISTS (SELECT 1 FROM admin_bank_commands c
      WHERE c.order_id=p.id AND c.outcome='pending')) AS cancelling
    FROM payment_orders p WHERE active_document=? AND owner=? AND is_test=0 AND status_rank<20`)
    .bind(row.id,owner).first<{orderId:string;packageId:PackageId;name:string;url:string|null;
      status:string;payment_id:string|null;cancelling:number}>();
  if (active) {
    const url = !active.cancelling&&beforeCharge(active.status) ? paymentUrl(active.url) : null;
    const deliveryEmail=owner.startsWith('guest:')?database().prepare(`SELECT c.email FROM payment_orders p
      JOIN checkout_emails c ON c.order_id=p.id WHERE p.active_document=? AND p.owner=?`)
      .bind(row.id,owner).first<{email:string}>()?.email:undefined;
    document.billing.activePayment = {orderId:active.orderId,packageId:active.packageId,name:active.name,url,deliveryEmail,
      canCancel:Boolean(url&&bankId(active.payment_id)&&beforeCharge(active.status)),cancelPending:!!active.cancelling};
    if (!url) document.billing.checkRequired = true;
  }
  return document;
}

function checkRequired(status:number, cause?:unknown) {
  return new PaymentError(status,'Результат оплаты уточняется. Нажмите «Проверить оплату».',
    {code:'PAYMENT_CHECK_REQUIRED',stage:'reconciliation',retryable:false,cause});
}

async function latestOrder(id:string,owner:string){return database().prepare(`SELECT ${orderColumns} FROM payment_orders WHERE document_id=? AND owner=? ORDER BY created_at DESC,rowid DESC LIMIT 1`).bind(id,owner).first<Order>()}
async function orderById(id:string){return database().prepare(`SELECT ${orderColumns} FROM payment_orders WHERE id=? AND is_test=0`).bind(id).first<Order>()}

// Capture the specific rejected attempt before a GetState read. An older response cannot release a newer intent.
export function rejectedCommandToVerify(orderId:string) {
  return database().prepare(`SELECT request_id AS id FROM admin_bank_commands
    WHERE order_id=? AND outcome='pending' AND rejection_reported=1`).bind(orderId).first<{id:string}>()?.id;
}

/** Called only after token verification or a direct authenticated bank API response. */
export async function applyBankState(data:BankData, source:'bank_response'|'notification'='bank_response', rejectedCommand?:string){
  const started = performance.now();
  const order = typeof data.OrderId === 'string' ? await orderById(data.OrderId) : null;
  if (!order) {
    if (source === 'notification') diagnostic('payment.notification_rejected',{reason:'unknown_order'},'warn');
    throw new PaymentError(404,'Заказ не найден.');
  }
  return withPaymentOrder(order.operation_id,async () => {
    const notification = source === 'notification';
    if (notification) diagnostic('payment.notification_received');
    const reject = (reason:string, message:string):never => {
      if (notification) diagnostic('payment.notification_rejected',{reason},'warn');
      throw new PaymentError(400,message);
    };
    const paymentId = bankId(data.PaymentId), amount = bankAmount(data.Amount), status = data.Status;
    if (!paymentId || amount === null || typeof status !== 'string') return reject('invalid_format','Неверный формат уведомления об оплате.');
    if (data.TerminalKey !== order.terminal_key || data.TerminalKey !== bankConfig(runtime()).terminalKey)
      return reject('unknown_terminal','Платёж не соответствует заказу.');
    const refund = status === 'REFUNDED' || status === 'PARTIAL_REFUNDED';
    if ((refund || FAILED_BANK_STATUSES.includes(status)) ? amount < 0 || amount > order.amount : amount !== order.amount)
      return reject('amount_mismatch','Сумма платежа не соответствует заказу.');
    if ((refund || status === 'CONFIRMED') && !successfulBankResponse(data))
      return reject('payment_not_confirmed','Банк не подтвердил операцию.');
    if (!Object.hasOwn(BANK_RANK,status)) {
      if (notification) diagnostic('payment.notification_rejected',{reason:'unsupported_status'},'warn');
      return;
    }
    let grantPhase = false;
    const db = database();
    try {
      const outcome = db.writeTransaction(() => {
        const current = db.prepare(`SELECT ${orderColumns} FROM payment_orders WHERE id=?`).bind(order.id).first<Order>();
        if (!current) throw new Error('Order disappeared');
        if (current.payment_id && current.payment_id !== paymentId) return {kind:'mismatch'};
        const wasPaid = ['CONFIRMED','PARTIAL_REFUNDED','REFUNDED'].includes(current.status);
        if (current.status_rank > BANK_RANK[status] || (wasPaid && !refund && status !== 'CONFIRMED') ||
            (FAILED_BANK_STATUSES.includes(current.status) && current.status !== status))
          return {kind:'stale'};
        const changed = current.status !== status;
        if (changed || !current.payment_id) {
          db.prepare(`UPDATE payment_orders SET payment_id=?,status=?,status_rank=?,updated_at=?,first_missing_at=0,
            reconcile_attempts=CASE WHEN status<>? THEN 0 ELSE reconcile_attempts END,
            reconcile_next_at=CASE WHEN status<>? THEN 0 ELSE reconcile_next_at END,
            active_document=CASE WHEN ? THEN NULL ELSE active_document END WHERE id=?`)
            .bind(paymentId,status,BANK_RANK[status],Date.now(),status,status,FAILED_BANK_STATUSES.includes(status)?1:0,current.id).run();
        }
        const eventId=crypto.randomUUID();
        const added = db.prepare('INSERT OR IGNORE INTO payment_events (id,order_id,status,amount,created_at) VALUES (?,?,?,?,?)')
          .bind(eventId,current.id,status,amount,Date.now()).run().meta.changes;
        if (changed && status === 'CONFIRMED') {
          const confirmedAt = Date.now();
          db.prepare('DELETE FROM metrika_purchases WHERE order_id=? AND confirmed_at IS NULL AND created_at<=?')
            .bind(current.id,confirmedAt-openOrderRetention).run();
          db.prepare('UPDATE metrika_purchases SET confirmed_at=? WHERE order_id=? AND confirmed_at IS NULL')
            .bind(confirmedAt,current.id).run();
          if (current.created_at<=confirmedAt-openOrderRetention) {
            db.prepare("UPDATE metrika_payments SET client_id=NULL,state='expired',updated_at=? WHERE order_id=? AND state='pending'")
              .bind(confirmedAt,current.id).run();
          }
        } else if (refund || FAILED_BANK_STATUSES.includes(status)) {
          db.prepare('DELETE FROM metrika_purchases WHERE order_id=?').bind(current.id).run();
          db.prepare("UPDATE metrika_payments SET client_id=NULL,state='expired',updated_at=? WHERE order_id=? AND state='pending'")
            .bind(Date.now(),current.id).run();
        }
        let granted = false;
        if (status === 'CONFIRMED' || status === 'PARTIAL_REFUNDED') {
          grantPhase = true;
          // A customer can change their preferred package while an earlier link is still payable.
          granted = db.prepare("UPDATE documents SET billing_state='paid',selected_package=? WHERE id=? AND owner=? AND billing_state='unpaid'")
            .bind(current.package_id,current.document_id,current.owner).run('payment.grant_access').meta.changes === 1;
          const doc = db.prepare('SELECT billing_state,owner FROM documents WHERE id=?').bind(current.document_id).first();
          if (doc) {
            if (doc.owner!==current.owner || !hasAccess(String(doc.billing_state))) throw new Error('Access update incomplete');
          } else {
            // The user can delete a paid document while its financial audit history survives.
            // The current event alone cannot prove that access was previously granted.
            const appliedBefore = wasPaid && db.prepare(`SELECT 1 FROM payment_events WHERE order_id=? AND id<>?
              AND status IN ('CONFIRMED','PARTIAL_REFUNDED') LIMIT 1`).bind(current.id,eventId).first();
            if (!appliedBefore) throw new Error('Access update incomplete');
          }
        } else if (status === 'REFUNDED') {
          db.prepare("UPDATE documents SET billing_state='refunded' WHERE id=? AND owner=? AND billing_state IN ('unpaid','paid')")
            .bind(current.document_id,current.owner).run();
        }
        if (granted) openOrderReview(current.id,Date.now());
        if (granted) queuePaidWord(db,current.id);
        // A replay of the same signed event cannot clear a manual decision.
        if (refund && (changed || (status==='PARTIAL_REFUNDED' && added)))
          recordRefund(current.id,status==='REFUNDED',Date.now());
        // An earlier intermediate reply can arrive after a failed confirmation.
        // Keep recovery scheduled until a verified final state is fully applied.
        if (refund || status==='CONFIRMED' || FAILED_BANK_STATUSES.includes(status))
          db.prepare('UPDATE payment_orders SET notification_failed_at=0 WHERE id=? AND notification_failed_at<>0').bind(current.id).run();
        const closed=status==='REFUNDED'||FAILED_BANK_STATUSES.includes(status);
        const stillPayable=['NEW','FORM_SHOWED','CONFIRMED'].includes(status);
        if(closed || (!notification && stillPayable && rejectedCommand)) {
          // A provider refusal only becomes final after a separate current bank state agrees.
          const decision=closed?'completed':'declined';
          const result=db.prepare(`UPDATE admin_bank_commands SET outcome=? WHERE order_id=? AND outcome='pending'
            AND (?=1 OR (rejection_reported=1 AND request_id=?)) RETURNING actor`)
            .bind(decision,current.id,Number(closed),rejectedCommand??null).first<{actor:string}>();
          if(result) db.prepare('INSERT INTO admin_events(id,actor,action,target,created_at) VALUES(?,?,?,?,?)')
            .bind(crypto.randomUUID(),result.actor,'payment.command_'+decision,current.id,Date.now()).run();
        }
        return {kind:'applied',previousStatus:current.status,changed,duplicate:added===0,granted};
      }, source === 'notification' ? 'payment.apply_notification' : 'payment.apply_bank_state');
      if (outcome.kind === 'mismatch') return reject('payment_mismatch','Платёж не соответствует заказу.');
      if (outcome.kind === 'stale') {
        if (notification) diagnostic('payment.notification_rejected',{reason:'stale_status'},'warn');
        return;
      }
      if (outcome.changed) diagnostic('payment.status_changed',{previousStatus:outcome.previousStatus,status});
      if (notification && outcome.duplicate) diagnostic('payment.notification_duplicate',{status});
      if (outcome.granted) {
        diagnostic('payment.access_granted');
        if(status==='CONFIRMED')kickContractMail();
      }
      if (notification) diagnostic('operation.completed',{component:'payments',stage:'notification',durationMs:Math.round(performance.now()-started)});
    } catch(cause) {
      if (cause instanceof PaymentError) throw cause;
      if (grantPhase) diagnostic('payment.access_grant_failed',{errorCode:'PAYMENT_ACCESS_ERROR',retryable:false},'error');
      if (notification) {
        diagnostic('payment.notification_rejected',{reason:grantPhase?'access_grant':'database',errorCode:normalizeError(cause).code},'error');
        // Best effort while SQLite is available. A full storage outage still returns a failing HTTP response to the bank.
        try { db.prepare(`UPDATE payment_orders SET notification_failed_at=?,reconcile_attempts=0,reconcile_next_at=0
          WHERE id=? AND notification_failed_at=0`).bind(Date.now(),order.id).run(); }
        catch (failure) { diagnostic('payment.reconciliation_failed',{errorCode:normalizeError(failure).code},'error'); }
      }
      throw cause;
    }
  });
}

async function refreshBankState(order:Order,paymentId:string,deadline:number){
  const rejectedCommand=rejectedCommandToVerify(order.id);
  const result=await bankRequest(runtime(),'GetState',{PaymentId:paymentId},deadline);
  if(!successfulBankResponse(result))throw new PaymentError(502,'Не удалось проверить оплату в банке. Повторите проверку позже.',{code:'BANK_REQUEST_REJECTED',stage:'bank_request'});
  // Validate the exact ID requested as well as the immutable order/amount.
  if(result.OrderId!==order.id||bankId(result.PaymentId)!==paymentId)throw new PaymentError(502,'Ответ банка не соответствует платежу.');
  await applyBankState(result,'bank_response',rejectedCommand);
  return result;
}

async function reconcile(order:Order, deadline:number, now:number, allowCancel:boolean){
  const request = (method:'GetState'|'Cancel'|'CheckOrder', params:BankData) =>
    bankRequest(runtime(),method,params,deadline);
  if(order.terminal_key!==bankConfig(runtime()).terminalKey)throw new PaymentError(503,'Проверка этого платежа временно недоступна. Обратитесь в поддержку.');
  // The process can stop after dispatching Init and before recording its outcome.
  if (order.status==='INITIALIZING') {
    const changed = database().prepare(`UPDATE payment_orders SET status='INIT_OUTCOME_UNKNOWN',updated_at=?
      WHERE id=? AND status='INITIALIZING' AND checked_at=? AND payment_id IS NULL`).bind(now,order.id,now).run().meta.changes;
    if (changed) {
      diagnostic('payment.status_changed',{previousStatus:'INITIALIZING',status:'INIT_OUTCOME_UNKNOWN'});
      diagnostic('payment.init_outcome_unknown',{errorCode:'PAYMENT_CHECK_REQUIRED',retryable:false},'warn');
      order={...order,status:'INIT_OUTCOME_UNKNOWN'};
    }
  }
  let paymentId=order.payment_id;
  if(!paymentId){
    // Recover an Init whose HTTP response was lost; never blindly create a second payment.
    const result=await request('CheckOrder',{OrderId:order.id});
    // Bank error 335 explicitly means this OrderId does not exist on this terminal.
    // Wait beyond the request timeout and release only a never-initialized order.
    // Unknown errors, existing payment IDs and concurrent notifications stay closed.
    if(result.Success===false && String(result.ErrorCode)==='335') {
      const db = database();
      const contradictory = (result.OrderId !== undefined && result.OrderId !== order.id) ||
        (result.TerminalKey !== undefined && result.TerminalKey !== order.terminal_key) ||
        result.PaymentId !== undefined || result.PaymentURL !== undefined ||
        (result.Payments !== undefined && (!Array.isArray(result.Payments) || result.Payments.length !== 0));
      if (contradictory) {
        db.prepare('UPDATE payment_orders SET first_missing_at=0 WHERE id=? AND checked_at=?').bind(order.id,now).run();
        throw checkRequired(502);
      }
      if (order.created_at >= now-120000 || order.payment_url) return;
      const released = db.prepare(`UPDATE payment_orders SET status='INIT_FAILED',active_document=NULL,updated_at=?
        WHERE id=? AND status IN ('INITIALIZING','INIT_OUTCOME_UNKNOWN') AND status_rank=0 AND payment_id IS NULL
        AND payment_url IS NULL AND first_missing_at>0 AND first_missing_at<=? AND checked_at=?`)
        .bind(now,order.id,now-30000,now).run().meta.changes;
      if (released) diagnostic('payment.status_changed',{previousStatus:order.status,status:'INIT_FAILED'});
      else db.prepare(`UPDATE payment_orders SET first_missing_at=? WHERE id=? AND checked_at=?
        AND first_missing_at=0 AND status_rank=0 AND active_document IS NOT NULL`).bind(now,order.id,now).run();
      return;
    }
    database().prepare('UPDATE payment_orders SET first_missing_at=0 WHERE id=? AND checked_at=?').bind(order.id,now).run();
    if(!successfulBankResponse(result)) throw new PaymentError(502,'Не удалось проверить оплату в банке.',
      {code:'BANK_REQUEST_REJECTED',stage:'reconciliation'});
    if(result.OrderId!==order.id || result.TerminalKey!==order.terminal_key || !Array.isArray(result.Payments) || result.Payments.length!==1)
      throw checkRequired(502);
    paymentId=bankId((result.Payments[0] as BankData)?.PaymentId);
    if(!paymentId)throw checkRequired(502);
  }
  const state=await refreshBankState(order,paymentId,deadline);
  if (!allowCancel || state.Status!=='NEW') return;
  // If Init's response was lost, the customer never received a payment link.
  // Only an untouched NEW payment may be cancelled automatically. A new order
  // is allowed only after GetState confirms that the old payment is closed.
  const current=await orderById(order.id);
  if(current&&!current.payment_url&&current.status==='NEW'&&current.created_at<now-30000){
    const reserved = database().prepare(`UPDATE payment_orders SET cancel_requested_at=?
      WHERE id=? AND status='NEW' AND cancel_requested_at=0 AND payment_url IS NULL AND payment_id=?
        AND NOT EXISTS (SELECT 1 FROM admin_bank_commands c WHERE c.order_id=payment_orders.id AND c.outcome='pending')`)
      .bind(Date.now(),order.id,paymentId).run().meta.changes;
    if (!reserved) return;
    const cancelled=await request('Cancel',{PaymentId:paymentId});
    if(!successfulBankResponse(cancelled))throw new PaymentError(502,'Не удалось подтвердить отмену платежа. Проверьте оплату позже.',{code:'BANK_REQUEST_REJECTED',stage:'reconciliation'});
    const finalState=await request('GetState',{PaymentId:paymentId});
    if(!successfulBankResponse(finalState)||finalState.OrderId!==order.id||bankId(finalState.PaymentId)!==paymentId)throw new PaymentError(502,'Статус платежа пока уточняется.');
    await applyBankState(finalState);
  }
}

async function checkOrder(order:Order, deadline:number, backgroundClaim?:number) {
  const now=backgroundClaim ?? Date.now();
  if (backgroundClaim===undefined) {
    const fresh=['INITIALIZING','INIT_OUTCOME_UNKNOWN'].includes(order.status) && order.created_at>now-30000;
    if (fresh || !claimPaymentCheck(database(),order.id,now)) {
      diagnostic('payment.status_checked',{status:order.status});
      return;
    }
  }
  try {
    await reconcile(order, deadline, now, backgroundClaim===undefined);
    const current = await orderById(order.id);
    diagnostic('payment.status_checked',{status:current?.status});
  } catch(cause) {
    diagnostic('payment.reconciliation_failed',{errorCode:normalizeError(cause).code},'error');
    throw cause;
  } finally {
    if (backgroundClaim===undefined) releasePaymentCheck(database(),order.id,now);
  }
}

// The worker has reserved this immutable order and its attempt in SQLite before calling here.
export async function backgroundPaymentCheck(id:string,claimedAt:number) {
  const order=await orderById(id);
  if (order) await checkOrder(order,performance.now()+SITE_MS,claimedAt);
}

export async function checkout(documentId:string,owner:string,email:string,packageId:PackageId,offerKey?:string,existingOrderId?:string,clientId?:string,revision?:number){
  const deadline = performance.now()+SITE_MS;
  const row=await ownedDocument(documentId,owner);
  if(row.isTest)throw new PaymentError(409,'Для тестового заказа используйте тестовое подтверждение.');
  if(hasAccess(row.billingState))return {document:await presentPaymentDocument(row,owner),paymentUrl:null};
  if(row.billingState==='refunded')throw new PaymentError(409,'Оплата этого договора возвращена. Обратитесь в поддержку.');
  if(!JSON.parse(row.body).sections?.length)throw new PaymentError(409,'Сначала завершите интервью и создайте черновик.');
  if(row.lockUntil&&row.lockUntil>Date.now())throw new PaymentError(409,'Дождитесь завершения текущего действия.');
  if(row.selectedPackage!==packageId)throw new PaymentError(409,'Выбор пакета изменился. Проверьте заказ перед оплатой.');
  const config=checkoutConfig(runtime());
  const existing=await database().prepare(`SELECT ${orderColumns} FROM payment_orders WHERE active_document=? AND owner=?`).bind(documentId,owner).first<Order>();
  if(existing){
    return withPaymentOrder(existing.operation_id,async()=>{
      diagnostic('payment.checkout_started');
      if(owner.startsWith('guest:')){
        const contact=database().prepare('SELECT email FROM checkout_emails WHERE order_id=?').bind(existing.id).first<{email:string}>();
        if(!contact||contact.email!==email.toLowerCase())throw new PaymentError(409,'Для открытого платежа уже указан адрес. Сначала проверьте состояние оплаты.');
      }
      if(existing.package_id!==packageId)throw new PaymentError(409,'Дождитесь закрытия предыдущей оплаты и проверьте её статус.');
      await checkOrder(existing,deadline);
      const order=(await orderById(existing.id))!;
      const current=await ownedDocument(documentId,owner);
      if(hasAccess(current.billingState))return {document:await presentPaymentDocument(current,owner),paymentUrl:null};
      // A request that started by recovering an earlier checkout only resolves that order.
      // An explicit later checkout may start a fresh payment after confirmed closure.
      if(!order.active_document)throw new PaymentError(409,'Предыдущий платёж закрыт. Вы можете начать новую оплату.');
      if(current.selectedPackage!==packageId)throw new PaymentError(409,'Выбор пакета изменился. Проверьте заказ ещё раз.');
      if(order.status==='REFUNDED')throw new PaymentError(409,'Оплата возвращена. Обратитесь в поддержку.');
      if (existingOrderId!==order.id) {
        const saved=database().prepare('SELECT package_snapshot FROM payment_orders WHERE id=?').bind(order.id).first<{package_snapshot:string}>();
        const sold=JSON.parse(saved!.package_snapshot) as OrderSnapshot;
        if ((offerKey || packageId!=='contract') && offerKeyFor(sold,sold.terms)!==offerKey)
          throw new PaymentError(409,'Условия открытого заказа отличаются. Обновите страницу и проверьте заказ ещё раз.');
      }
      const document=await presentPaymentDocument(current,owner);
      const active=document.billing?.activePayment;
      if(!active?.url||active.orderId!==order.id)throw checkRequired(409);
      return {document,paymentUrl:active.url};
    });
  }
  if(revision!==undefined&&revision!==row.revision)throw new PaymentError(409,'Договор изменился. Обновите страницу и проверьте текст перед оплатой.');
  const id=crypto.randomUUID();
  if (existingOrderId) throw new PaymentError(409,'Предыдущий платёж закрыт. Проверьте текущие условия перед новой оплатой.');
  const attribution = canAttributePurchase(env,config) ? clientId : undefined;
  const operationId='o_'+crypto.randomUUID();
  return withPaymentOrder(operationId,()=>createPayment(id,operationId,documentId,owner,email,config.terminalKey,packageId,offerKey,deadline,row.revision,attribution));
}

async function createPayment(id:string,operationId:string,documentId:string,owner:string,email:string,terminalKey:string,packageId:PackageId,offerKey:string|undefined,deadline:number,revision:number,clientId?:string){
  const now=Date.now();
  // Prepare parameters before reserving the order, so bad receipt config cannot strand it.
  diagnostic('payment.checkout_started');
  const params=initParameters(runtime(),id,documentId,email,packageId);
  const limitKey=await digest('payment-init:'+owner);
  const attempts=await database().prepare('INSERT INTO auth_limits (key,count,expires_at) VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,expires_at=CASE WHEN expires_at<=? THEN excluded.expires_at ELSE expires_at END RETURNING count,expires_at').bind(limitKey,now+600000,now,now).first<{count:number;expires_at:number}>();
  if(attempts && attempts.count>10) {
    const error = new PaymentError(429,'Слишком много попыток оплаты. Повторите позже.',{code:'RATE_LIMITED',stage:'checkout'});
    error.retryAfterSeconds = Math.max(1,Math.ceil((attempts.expires_at-now)/1000));
    diagnostic('rate_limit.exceeded',{limitType:'payment_order',retryAfterSeconds:error.retryAfterSeconds},'warn');
    throw error;
  }
  const db=database();
  let registered=false;
  const snapshot=db.writeTransaction(() => {
    const offer=quotedPackage(packageId,offerKey);
    if (offer instanceof HttpError) return offer;
    const created=db.prepare("INSERT OR IGNORE INTO payment_orders (id,operation_id,document_id,owner,active_document,amount,terminal_key,status,status_rank,created_at,updated_at,checked_at,package_snapshot) SELECT ?,?,id,owner,id,?,?,'INITIALIZING',0,?,?,0,? FROM documents WHERE id=? AND owner=? AND is_test=0 AND billing_state='unpaid' AND selected_package=? AND (lock_until IS NULL OR lock_until<?)")
      .bind(id,operationId,offer.amount,terminalKey,now,now,JSON.stringify(offer),documentId,owner,offer.id,now).run('payment.create_order');
    if(created.meta.changes!==1)return new PaymentError(409,'Платёж уже создаётся. Нажмите «Проверить оплату».');
    registered=registerCheckout(id,owner,email,now,offer.signature ? configuredReviewer() : undefined);
    freezeCheckout(db,id,revision);
    if (clientId) db.prepare('INSERT INTO metrika_purchases(order_id,client_id,transaction_id,created_at) VALUES(?,?,?,?)')
      .bind(id,clientId,crypto.randomUUID(),now).run();
    rememberMetrikaPayment(db,id,clientId);
    return offer;
  });
  if (snapshot instanceof Error) throw snapshot;
  if(registered)void recordServerGoal('registration_complete',clientId);
  diagnostic('payment.order_created');
  diagnostic('payment.init_started');
  const started = performance.now();
  let result:BankData;
  let definitive = false;
  try {
    result=await bankRequest(runtime(),'Init',params,deadline);
    if(!successfulBankResponse(result)){
      // Documented request validation errors, before acceptance. Internal errors,
      // duplicate IDs (20) and unrecognised codes still require CheckOrder.
      definitive = ['12','64'].includes(String(result.ErrorCode)) &&
        result.PaymentId === undefined && result.PaymentURL === undefined &&
        (result.TerminalKey === undefined || result.TerminalKey === terminalKey) && (result.OrderId === undefined || result.OrderId === id);
      throw new PaymentError(502,'Банк отклонил параметры платежа.',{code:'BANK_REQUEST_REJECTED',stage:'init',retryable:false});
    }
    if(result.OrderId!==id || result.TerminalKey!==terminalKey || bankAmount(result.Amount)!==snapshot.amount ||
        !bankId(result.PaymentId) || !paymentUrl(result.PaymentURL) || typeof result.Status!=='string' || !Object.hasOwn(BANK_RANK,result.Status))
      throw new PaymentError(502,'Ответ банка требует проверки.',{code:'BANK_RESPONSE_INVALID',stage:'init',retryable:false});
  } catch(cause) {
    const state = definitive ? 'INIT_FAILED' : 'INIT_OUTCOME_UNKNOWN';
    const changed = database().prepare(`UPDATE payment_orders SET status=?,active_document=CASE WHEN ? THEN NULL ELSE active_document END,
      updated_at=? WHERE id=? AND status='INITIALIZING' AND status_rank=0 AND payment_id IS NULL`).bind(state,definitive?1:0,Date.now(),id).run().meta.changes;
    if (changed) diagnostic('payment.status_changed',{previousStatus:'INITIALIZING',status:state});
    diagnostic(definitive ? 'payment.init_failed' : 'payment.init_outcome_unknown',
      {errorCode:normalizeError(cause).code,durationMs:Math.round(performance.now()-started),retryable:false}, 'warn');
    if (definitive && changed) throw cause;
    throw checkRequired(502,cause);
  }
  await applyBankState(result);
  const linked=database().prepare(`UPDATE payment_orders SET payment_url=? WHERE id=? AND payment_id=?
    AND active_document IS NOT NULL AND cancel_requested_at=0 AND status_rank<20`)
    .bind(paymentUrl(result.PaymentURL),id,bankId(result.PaymentId)).run().meta.changes;
  diagnostic('payment.init_succeeded',{durationMs:Math.round(performance.now()-started)});
  const current=await ownedDocument(documentId,owner);
  if (hasAccess(current.billingState)) return {document:await presentPaymentDocument(current,owner),paymentUrl:null};
  if (current.selectedPackage!==packageId) throw new PaymentError(409,'Выбор пакета изменился. Проверьте заказ ещё раз.');
  if (!linked) throw checkRequired(409);
  const document=await presentPaymentDocument(current,owner);
  const active=document.billing?.activePayment;
  const url=active?.orderId===id ? active.url : null;
  if(!url)throw checkRequired(409);
  void recordServerGoal('checkout_started',clientId);
  return {document,paymentUrl:url};
}
export async function paymentStatus(documentId:string,owner:string){
  const deadline = performance.now()+SITE_MS;
  const row=await ownedDocument(documentId,owner);
  const order=await latestOrder(documentId,owner);
  if (row.isTest) return {document:await presentPaymentDocument(row,owner),status:order?.status ?? 'NOT_STARTED'};
  if(!order)return {document:await presentPaymentDocument(row,owner),status:'NOT_STARTED'};
  return withPaymentOrder(order.operation_id,async()=>{
    if(order.status!=='INIT_FAILED')await checkOrder(order,deadline);
    const current=await ownedDocument(documentId,owner),updated=await orderById(order.id);
    return {document:await presentPaymentDocument(current,owner),status:updated?.status||'NOT_STARTED'};
  });
}

// A stale tab must never cancel a replacement payment. The client supplies only
// the IDs it saw, never the bank payment ID, the amount or an admin action.
export async function cancelPayment(documentId:string,owner:string,orderId:string){
  const doc=await ownedDocument(documentId,owner);
  const order=await orderById(orderId);
  if(doc.isTest||!order||order.document_id!==documentId||order.owner!==owner)
    throw new PaymentError(404,'Платёж не найден.');
  const currentOrder=async()=>{
    const latest=await latestOrder(documentId,owner);
    if(latest?.id!==orderId)throw new PaymentError(409,'Заказ изменился. Проверьте текущую оплату.');
    return latest;
  };
  const result=async()=>{
    const current=await ownedDocument(documentId,owner);
    const document=await presentPaymentDocument(current,owner);
    return {document,status:(await currentOrder()).status};
  };
  await currentOrder();
  if(!order.active_document||doc.billingState!=='unpaid'||order.status_rank>=20)return result();
  const paymentId=bankId(order.payment_id);
  if(!paymentId||!paymentUrl(order.payment_url))throw checkRequired(409);
  if(order.terminal_key!==bankConfig(runtime()).terminalKey)
    throw new PaymentError(409,'Для проверки платежа нужен исходный терминал. Обратитесь в поддержку.');
  await checkLimit('payment-cancel:'+owner,'payment_order',20,60_000,Date.now(),true);
  return withPaymentOrder(order.operation_id,async()=>{
    const deadline=performance.now()+SITE_MS;
    // Cancel also handles refunds at the bank. Always read fresh state, even
    // just after a regular poll. Never send it for an authorization or charge.
    const before=await refreshBankState(order,paymentId,deadline);
    if(order.cancel_requested_at)return result();
    if(typeof before.Status!=='string'||!Object.hasOwn(BANK_RANK,before.Status))throw checkRequired(502);
    if(!beforeCharge(before.Status))return result();
    // Leave time for the signed request before persisting a dispatch intent.
    if(deadline-performance.now()<1000)throw checkRequired(502);
    const now=Date.now();
    const requestId=crypto.randomUUID().replaceAll('-','').slice(0,30);
    const reserved=database().prepare(`UPDATE payment_orders SET cancel_requested_at=?,
      reconcile_attempts=0,reconcile_next_at=0 WHERE id=? AND document_id=? AND active_document=?
      AND owner=? AND is_test=0 AND payment_id=? AND terminal_key=? AND amount=? AND status=?
      AND payment_url IS NOT NULL AND cancel_requested_at=0
      AND EXISTS (SELECT 1 FROM documents d WHERE d.id=payment_orders.document_id
        AND d.owner=payment_orders.owner AND d.billing_state='unpaid' AND d.is_test=0)
      AND NOT EXISTS (SELECT 1 FROM admin_bank_commands c WHERE c.order_id=payment_orders.id AND c.outcome='pending')`)
      .bind(now,orderId,documentId,documentId,owner,paymentId,order.terminal_key,order.amount,before.Status).run();
    if(!reserved.meta.changes)return result();
    let refused=false;
    try{
      const reply=await bankRequest(runtime(),'Cancel',{PaymentId:paymentId,ExternalRequestId:requestId},deadline);
      refused=definitiveCancelRejection(reply,orderId,paymentId,order.terminal_key,requestId);
    }catch{ /* A lost response must not trigger another Cancel. */ }
    // Only verified state or a signed notification releases active_document.
    try{await refreshBankState(order,paymentId,deadline);}
    catch{ if(!refused)return result(); }
    if(refused){
      // Release only this rejected command, even if the second read timed out.
      // The original payment still blocks deletion and a new checkout. Any
      // manual retry must start with another successful, fresh GetState.
      const released=database().prepare(`UPDATE payment_orders SET cancel_requested_at=0
        WHERE id=? AND active_document=? AND cancel_requested_at=? AND status IN ('NEW','FORM_SHOWED')`)
        .bind(orderId,documentId,now).run();
      if(released.meta.changes)throw new PaymentError(409,'Банк не отменил платёж. Закройте форму оплаты и повторите попытку или обратитесь в поддержку.');
    }
    return result();
  });
}

export async function selectPackage(documentId:string,owner:string,packageId:PackageId,offerKey?:string) {
  const row=await ownedDocument(documentId,owner);
  if (row.isTest) {
    selectTestPackage(documentId,owner,packageId);
    return presentPaymentDocument(await ownedDocument(documentId,owner),owner);
  }
  if(row.billingState!=='unpaid'||!JSON.parse(row.body).sections?.length)
    throw new PaymentError(409,'Пакет выбирается после подготовки черновика и до оплаты.');
  const db=database();
  // Selecting a package only records the preference. Checkout owns the single active payment.
  const changed=db.writeTransaction(() => {
    const offer=quotedPackage(packageId,offerKey);
    if (offer instanceof HttpError) return offer;
    return db.prepare(`UPDATE documents SET selected_package=? WHERE id=? AND owner=? AND billing_state='unpaid'
    AND (lock_until IS NULL OR lock_until<?)`)
    .bind(packageId,documentId,owner,Date.now()).run();
  });
  if (changed instanceof HttpError) throw changed;
  if(changed.meta.changes!==1)throw new PaymentError(409,'Заказ уже изменился. Проверьте оплату и откройте документ заново.');
  return presentPaymentDocument(await ownedDocument(documentId,owner),owner);
}
