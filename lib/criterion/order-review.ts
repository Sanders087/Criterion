import {deadlineRule,fulfillmentDueAt} from './deadlines';
import {kickChatMail,queueChatMail} from './chat-mail';
import {chatEvent} from './chat-events';
import {orderAccess} from './refund-access';
import {env} from '../runtime';
import {configuredReviewer,activeReviewer} from './admin-access';
import {HttpError} from './app-error';
import {getAccount} from './auth';
import {documentOwner} from './guest';
import type {Contract,Section} from './domain';
import type {ReviewSummary} from './packages';

// Provisional rule until the business calendar is approved. Payment starts
// the clock, even when the customer submits a version several days later.
export function openOrderReview(orderId:string,paidAt:number) {
  env.DB.prepare(`INSERT INTO order_reviews(order_id,paid_at,due_at,deadline_rule)
    SELECT id,?,?,? FROM payment_orders WHERE id=? AND status IN ('CONFIRMED','PARTIAL_REFUNDED')
    AND json_extract(package_snapshot,'$.id') IN ('video','consultation')
    ON CONFLICT(order_id) DO NOTHING`).bind(paidAt,fulfillmentDueAt(paidAt),deadlineRule,orderId).run();
}

export type ReviewFields={
  review_state:ReviewSummary['status']|null; reviewer_id:string|null; version_number:number|null;
  submitted_at:number|null; due_at:number|null;
};
export const reviewColumns='r.state AS review_state,r.reviewer_id,r.version_number,r.submitted_at,r.due_at';
export function summary(row:ReviewFields,actor?:string):ReviewSummary|undefined {
  if(!row.review_state)return;
  return {
    status:row.review_state,dueAt:row.due_at!,
    ...(row.version_number?{number:row.version_number,submittedAt:row.submitted_at!}:{}),
    ...(actor && (row.review_state==='waiting'||row.reviewer_id===actor) && activeReviewer(actor)?{canReview:true}:{}),
  };
}

// A missing row denotes a legacy purchase. New purchases require explicit
// handoff and a currently authorised reviewer, even on older service routes.
export function requireReviewOperator(orderId:string,actor:string) {
  const row=env.DB.prepare('SELECT reviewer_id,state FROM order_reviews WHERE order_id=?').bind(orderId)
    .first<{reviewer_id:string|null,state:string}>();
  if(!row)return;
  if(row.state==='waiting')throw new HttpError(409,'Клиент ещё не передал договор на проверку.');
  if(row.reviewer_id!==actor || !activeReviewer(actor))throw unavailable();
}
function unavailable(){return new HttpError(404,'Проверка договора недоступна.');}

type Scope=ReviewFields & {owner:string;document_id:string;status:string;is_test:number;request_id:string|null;document_revision:number|null};
export async function orderActor(req:Request,id:string) {
  const account=await getAccount();
  const order=env.DB.prepare('SELECT document_id,owner FROM payment_orders WHERE id=?').bind(id).first<{document_id:string,owner:string}>();
  if(!order)throw unavailable();
  if(order.owner.startsWith('guest:') && account?.userId!==configuredReviewer())return documentOwner(req,order.document_id);
  if(!account)throw new HttpError(401,'Войдите в личный кабинет.');
  return account.userId;
}
export function reviewAccess(id:string,actor:string,allowRefund=false) {
  const row=env.DB.prepare(`SELECT ${reviewColumns},r.request_id,r.document_revision,p.document_id,p.owner,p.status,p.is_test
    FROM order_reviews r JOIN payment_orders p ON p.id=r.order_id
    WHERE p.id=? AND json_extract(p.package_snapshot,'$.id') IN ('video','consultation')
      AND json_extract(p.package_snapshot,'$.signature')=1`).bind(id).first<Scope>();
  if(!row || (!['CONFIRMED','PARTIAL_REFUNDED'].includes(row.status) &&
    !(allowRefund && row.status==='REFUNDED')))throw unavailable();
  if(actor!==row.owner){
    if(row.reviewer_id!==actor || !activeReviewer(actor))throw unavailable();
  } else if(!actor.startsWith('guest:') && !env.DB.prepare("SELECT 1 FROM accounts WHERE id=? AND status='active'").bind(actor).first()){
    throw unavailable();
  }
  const access=orderAccess(id);
  if(!allowRefund&&!access.review)throw unavailable();
  return {...row,access};
}
export type ReviewSnapshot={number:number;at:string;title:string;sections:Section[]};
export function getReview(id:string,actor:string) {
  const scope=reviewAccess(id,actor,true);
  // A reviewer may need the submitted text to prepare another paid service.
  // This exception never opens the customer's snapshot, editor or signed files.
  if(scope.owner===actor){
    if(!scope.access.contract || !scope.access.review)throw unavailable();
  }else if(!scope.access.review && !scope.access.video && !scope.access.consultation)throw unavailable();
  const review=summary(scope,actor);
  if(scope.review_state==='waiting')return {review};
  const item=env.DB.prepare('SELECT snapshot FROM order_reviews WHERE order_id=?').bind(id).first<{snapshot:string}>();
  if(!item?.snapshot)throw unavailable();
  return {review,snapshot:JSON.parse(item.snapshot) as ReviewSnapshot};
}

type Choice = {requestId:string;revision:number;number:number};
export function submitReview(id:string,actor:string,choice:Choice) {
  const db=env.DB;
  const result=db.writeTransaction(()=>{
    const row=reviewAccess(id,actor,true);
    if(row.owner!==actor||!(row.access.review||row.access.video||row.access.consultation))throw unavailable();
    if(row.review_state!=='waiting'){
      if(row.request_id===choice.requestId && row.version_number===choice.number && row.document_revision===choice.revision)
        return {review:summary(row)};
      throw new HttpError(409,'Договор уже передан на проверку. Обновите статус заказа.');
    }
    const source=db.prepare(`SELECT body,revision,lock_until FROM documents WHERE owner=? AND id=? AND billing_state='paid'`)
      .bind(actor,row.document_id).first<{body:string,revision:number,lock_until:number|null}>();
    if(!source)throw unavailable();
    const now=Date.now();
    if(source.revision!==choice.revision || (source.lock_until??0)>now)
      throw new HttpError(409,'Договор изменился. Откройте его заново и проверьте выбранную версию.');
    const doc=JSON.parse(source.body) as Contract;
    const version=doc.versions?.length ? doc.versions.find(v=>v.number===choice.number)
      : choice.number===1 ? {number:1,sections:doc.sections,at:doc.updatedAt} : undefined;
    if(!version?.sections?.length)throw new HttpError(404,'Версия договора не найдена.');
    const reviewer=configuredReviewer();
    if(!reviewer||!activeReviewer(reviewer))throw new HttpError(503,'Передача на проверку временно недоступна. Ваша оплата сохранена.');
    if(reviewer===actor||db.prepare('SELECT 1 FROM checkout_emails WHERE order_id=? AND account_id=?').bind(id,reviewer).first())
      throw new HttpError(409,'Для проверки необходим отдельный аккаунт клиента.');
    const frozen:ReviewSnapshot={number:version.number,at:version.at,title:doc.title,
      sections:version.sections.map(({id,title,content})=>({id,title,content}))};
    const updated=db.prepare(`UPDATE order_reviews SET reviewer_id=?,state='submitted',request_id=?,document_revision=?,
      version_number=?,snapshot=?,submitted_at=? WHERE order_id=? AND state='waiting'`)
      .bind(reviewer,choice.requestId,choice.revision,choice.number,JSON.stringify(frozen),now,id).run();
    if(!updated.meta.changes)throw new HttpError(409,'Договор уже передан.');
    recordStep(id,actor,'review_submitted',now);
    const seq=chatEvent(id,'submitted',now);
    // An unanswered client prompt must not be retried after submission.
    db.prepare(`UPDATE handoff_reminders SET state='cancelled',updated_at=?
      WHERE order_id=? AND state='pending'`).bind(now,id).run();
    if(seq&&row.due_at!==null&&now>=row.due_at){
      queueChatMail(id,seq,now);
    }
    return {review:summary(reviewAccess(id,actor,true))};
  });
  const review=result.review;
  if(review?.submittedAt&&review.submittedAt>=review.dueAt)kickChatMail();
  return result;
}
function recordStep(id:string,actor:string,action:string,now:number) {
  env.DB.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)')
    .bind(crypto.randomUUID(),id,actor.startsWith('guest:')?'guest':actor,action,now).run();
}
export function startReview(id:string,actor:string){
  return env.DB.writeTransaction(()=>{
    const row=reviewAccess(id,actor);
    if(row.reviewer_id!==actor || row.owner===actor)throw unavailable();
    if(row.review_state==='working')return {review:summary(row,actor)};
    if(row.review_state!=='submitted')throw new HttpError(409,'Проверка недоступна на этом этапе.');
    env.DB.prepare("UPDATE order_reviews SET state='working' WHERE order_id=? AND state='submitted'").bind(id).run();
    const now=Date.now();
    recordStep(id,actor,'review_started',now);
    chatEvent(id,'working',now);
    return {review:summary(reviewAccess(id,actor),actor)};
  });
}
