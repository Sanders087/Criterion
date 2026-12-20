import {createHash} from 'node:crypto';
import {z} from 'zod';
import {env} from '../runtime';
import {adminRoles,configuredReviewer,recordAdminAction} from './admin-access';
import {HttpError} from './app-error';
import {orderAccess} from './refund-access';
import {kickContractMail} from './contract-mail';
import {kickIssueMail} from './issue-mail';
import {kickConsultationMail} from './consultation-mail';

const address=z.string().trim().email().max(64).toLowerCase();
export const requestInput=z.object({email:address,requestId:z.string().uuid(),confirmed:z.literal(true)}).strict();
export const deliveryInput=z.object({
  requestId:z.string().uuid(),version:z.number().int().nonnegative(),confirmed:z.literal(true),
  action:z.enum(['hold','resume','correct','retry_contract','retry_issue','dismiss_contract','dismiss_issue']),
  reason:z.string().trim().min(5).max(300).refine(t=>!/[\r\n@]|https?:\/\/|www\.|(?:\d[\s()+-]*){10}/i.test(t)),
  email:address.optional(),providerChecked:z.literal(true).optional(),
}).strict().refine(data=>(data.action==='correct')===(data.email!==undefined));
type Decision=z.infer<typeof deliveryInput>;
type RequestChange=z.infer<typeof requestInput>;
type MailRow={state:string;attempts:number;error:string|null;number?:number;generation:number;updated:number;
  available:number;received:number;nextAt:number};
type DeliveryMail={state:string;attempts:number;error:string|null;number?:number;canRetry:boolean;uncertain:boolean;canDismiss:boolean};
type Entry={at:number;actor:string;action:string;reason:string};
export type DeliverySummary={version:number;held:boolean;correctionRequested:boolean;canCorrect:boolean;
  canHold:boolean;canResume:boolean;documentRevision:number|null;verification:string|null;
  contract:DeliveryMail|null;issue:DeliveryMail|null;history:Entry[]};
type Scope={owner:string;status:string;active:number;guest:number;held:number;requested:string|null;
  revision:number|null;verification:string|null;serial:number;contact:string|null;document:string|null;account:string|null;
  blocked:number;paid:number;other:number;fulfillment:number;noticeSending:number};
const hash=(...parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const stale=()=>new HttpError(409,'Доставка изменилась. Обновите карточку заказа и снова проверьте действие.');
const missing=()=>new HttpError(404,'Заказ недоступен.');
const mismatch=()=>new HttpError(409,'Проверьте заявку клиента и подтверждение нового адреса.');

function scope(id:string){
  const now=Date.now();
  const row=env.DB.prepare(`SELECT p.owner,p.status,p.fulfillment_revision AS fulfillment,
    p.active_document IS NOT NULL AS active,p.owner LIKE 'guest:%' AS guest,
    d.id AS document,d.billing_state IN ('paid','refunded') AS paid,c.email AS contact,c.account_id AS account,
    a.id IS NULL OR a.status<>'active' OR a.email<>c.email AS blocked,
    coalesce(dc.version,0) AS serial,coalesce(dc.held,0) AS held,dc.requested_hash AS requested,
    s.revision,s.verification,
    (EXISTS(SELECT 1 FROM consultation_notifications n WHERE n.order_id=p.id AND n.state='sending' AND n.next_at>?)
      OR EXISTS(SELECT 1 FROM deadline_reminders m WHERE m.order_id=p.id AND m.state='sending' AND m.next_at>?
        AND m.kind IN ('customer_day','customer_soon'))
      OR EXISTS(SELECT 1 FROM handoff_reminders h WHERE h.order_id=p.id AND h.state='sending' AND h.next_at>?)) AS noticeSending,
    EXISTS(SELECT 1 FROM payment_orders p2 WHERE p2.document_id=p.document_id AND p2.id<>p.id
      AND p2.status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED')) AS other
    FROM payment_orders p LEFT JOIN documents d ON d.id=p.document_id AND d.owner=p.owner AND d.is_test=0
    LEFT JOIN checkout_emails c ON c.order_id=p.id LEFT JOIN accounts a ON a.id=c.account_id
    LEFT JOIN delivery_controls dc ON dc.order_id=p.id LEFT JOIN checkout_documents s ON s.order_id=p.id
    WHERE p.id=? AND p.is_test=0`).bind(now,now,now,id).first<Scope>();
  if(!row)throw missing();
  const contract=env.DB.prepare(`SELECT state,attempts,last_error AS error,generation,updated_at AS updated,
    next_at AS nextAt,attachment IS NOT NULL AS available,provider_id IS NOT NULL AS received
    FROM contract_mail WHERE order_id=?`).bind(id).first<MailRow>();
  const issue=env.DB.prepare(`SELECT state,attempts,last_error AS error,generation,updated_at AS updated,
    next_at AS nextAt,m.number,provider_id IS NOT NULL AS received,
    a.recipient=? AND i.number=(SELECT max(number) FROM review_issues WHERE order_id=m.order_id) AS available
    FROM review_issue_mail m JOIN review_issues i USING(order_id,number) JOIN review_approvals a USING(order_id,number)
    WHERE m.order_id=? ORDER BY m.number DESC LIMIT 1`).bind(row.contact,id).first<MailRow>();
  const rights=orderAccess(id);
  const open=!!row.document&&!!row.contact&&(!!row.active||['CONFIRMED','PARTIAL_REFUNDED'].includes(row.status))&&!['REFUNDED','REJECTED','CANCELED','REVERSED','INIT_FAILED','DEADLINE_EXPIRED'].includes(row.status);
  const busy=(m:MailRow|null)=>m?.state==='sending'&&m.nextAt>Date.now();
  const sending=!!row.noticeSending||busy(contract)||busy(issue);
  const held=!!row.held;
  // A refund during a hold still needs a verified owner for chat/history.
  const resolveHold=held&&(open||(row.status==='REFUNDED'&&!!row.document&&!!row.contact));
  function describe(job:MailRow|null,allowed:boolean):DeliveryMail|null{
    if(!job)return null;
    const uncertain=!job.received&&(job.state==='sending'&&!busy(job)||
      (['pending','failed'].includes(job.state)&&
       (job.error==='MAIL_OUTCOME_UNKNOWN'||(job.error==='RETRY_LIMIT'&&job.attempts>0))));
    const actionable=open&&allowed&&!!row.paid&&!job.received&&!busy(job);
    return {state:job.state,attempts:job.attempts,error:job.error,number:job.number,uncertain,
      canDismiss:actionable&&uncertain,
      canRetry:actionable&&(!held||uncertain)&&!row.blocked&&!!job.available&&job.error!=='DOCUMENT_INVALID'&&
        (job.state==='failed'||uncertain)};
  }
  const word=describe(contract,rights.contract),pair=describe(issue,rights.review);
  const history=env.DB.prepare(`SELECT created_at AS at,actor,action,reason FROM delivery_actions
    WHERE order_id=? ORDER BY rowid DESC LIMIT 30`).bind(id).all().results as Entry[];
  // A stale staff screen must not retry a different publication or confirmed message.
  const version=parseInt(hash(id,row,contract,issue,rights,sending).slice(0,12),16);
  const summary:DeliverySummary={version,held,correctionRequested:!!row.requested,canHold:open&&!held,
    canResume:resolveHold&&!row.requested&&!sending&&!row.blocked,
    canCorrect:resolveHold&&!!row.requested&&!!row.guest&&!!row.paid&&!row.other&&!row.blocked&&
      !sending&&!rights.pending&&!word?.uncertain&&!pair?.uncertain,
    documentRevision:row.revision,verification:row.verification,contract:word,issue:pair,history};
  return {row,summary};
}

export const deliverySummary=(id:string)=>scope(id).summary;
function duplicate(key:string,digest:string){
  const old=env.DB.prepare('SELECT digest FROM delivery_actions WHERE request_id=?').bind(key).first<{digest:string}>();
  if(old&&old.digest!==digest)throw stale();
  return !!old;
}
function audit(id:string,key:string,digest:string,actor:string,action:string,reason:string){
  env.DB.prepare(`INSERT INTO delivery_actions(request_id,order_id,digest,actor,action,reason,created_at)
    VALUES(?,?,?,?,?,?,?)`).bind(key,id,digest,actor,action,reason,Date.now()).run();
  if(actor!=='guest')recordAdminAction(actor,'delivery.'+action,id);
}
function pause(id:string,requested:string|null){
  env.DB.prepare(`INSERT INTO delivery_controls(order_id,version,held,requested_hash) VALUES(?,1,1,?)
    ON CONFLICT(order_id) DO UPDATE SET version=version+1,held=1,requested_hash=excluded.requested_hash`)
    .bind(id,requested).run();
  env.DB.prepare('UPDATE review_previews SET expires_at=0 WHERE order_id=?').bind(id).run();
}

// Only an original guest can nominate a new recipient. A staff action alone
// cannot transfer an unclaimed purchase to a different mailbox.
export function reportAddress(documentId:string,owner:string,input:RequestChange){
  if(!owner.startsWith('guest:'))throw missing();
  const db=env.DB;
  return db.writeTransaction(()=>{
    const order=db.prepare(`SELECT p.id FROM payment_orders p JOIN documents d ON d.owner=p.owner AND d.id=p.document_id
      WHERE p.owner=? AND p.active_document=? AND p.document_id=? AND p.is_test=0 AND d.is_test=0
      AND d.created_at>? AND d.billing_state IN ('paid','unpaid')`)
      .bind(owner,documentId,documentId,new Date(Date.now()-86400000).toISOString()).first<{id:string}>();
    if(!order)throw missing();
    const id=order.id,{row,summary}=scope(id);
    const digest=hash(id,owner,input);
    if(duplicate(input.requestId,digest))return {orderId:id,held:summary.held};
    if(!row.contact||row.blocked||row.other||!row.guest||(!summary.held&&!summary.canHold))throw stale();
    if(!row.requested&&row.contact===input.email)throw new HttpError(400,'Укажите исправленный адрес.');
    const recent=db.prepare("SELECT count(*) AS n FROM delivery_actions WHERE order_id=? AND action='request' AND created_at>?")
      .bind(id,Date.now()-3600000).first<{n:number}>();
    if((recent?.n??0)>=5)throw new HttpError(429,'Слишком много заявок. Повторите позже.');
    pause(id,hash(id,input.email));
    audit(id,input.requestId,digest,'guest','request','Запрос из исходной сессии заказа');
    return {orderId:id,held:true};
  });
}

function activeCustomer(email:string){
  const to=env.DB.prepare("SELECT id FROM accounts WHERE email=? AND status='active' AND email_verified_at IS NOT NULL")
    .bind(email).first<{id:string}>();
  if(!to||to.id===configuredReviewer()||Object.values(adminRoles(to.id)).some(Boolean))throw mismatch();
  return to.id;
}

function correctAddress(id:string,row:Scope,email:string){
  const db=env.DB;
  if(hash(id,email)!==row.requested||!row.document)throw mismatch();
  const target=activeCustomer(email);
  const now=Date.now();
  if(!db.prepare(`SELECT 1 FROM documents WHERE id=? AND owner=? AND billing_state IN ('paid','refunded')
    AND (lock_until IS NULL OR lock_until<?)`).bind(row.document,row.owner,now).first())throw stale();
  // A second correction request can reconfirm the checkout address.
  if(email===row.contact){
    if(target!==row.account)throw mismatch();
    db.prepare('UPDATE delivery_controls SET requested_hash=NULL WHERE order_id=?').bind(id).run();
    return;
  }
  // Preserve the receipt identity separately. Never mutate the account or
  // silently rewrite the recipient on an already approved pair.
  db.prepare(`UPDATE delivery_controls SET original_account_id=coalesce(original_account_id,?),
    original_email=coalesce(original_email,?),requested_hash=NULL WHERE order_id=?`).bind(row.account,row.contact,id).run();
  db.prepare('UPDATE checkout_emails SET email=?,account_id=? WHERE order_id=?').bind(email,target,id).run();
  db.prepare(`UPDATE handoff_reminders SET state='cancelled',updated_at=?
    WHERE order_id=? AND state IN ('sending','pending')`).bind(now,id).run();
  db.prepare(`UPDATE deadline_reminders SET state='cancelled',updated_at=?
    WHERE order_id=? AND kind IN ('customer_day','customer_soon') AND state IN ('sending','pending')`).bind(now,id).run();
  db.prepare(`UPDATE consultation_notifications SET state='cancelled',updated_at=?
    WHERE order_id=? AND state IN ('sending','pending')`).bind(now,id).run();
  db.prepare(`UPDATE review_issue_mail SET state='cancelled',updated_at=?
    WHERE order_id=? AND state IN ('pending','failed')`).bind(now,id).run();
  db.prepare('UPDATE review_previews SET expires_at=0 WHERE order_id=?').bind(id).run();
  // A new destination requires an independent key. Accepted mail cannot be
  // recalled and must not be sent again automatically.
  db.prepare(`UPDATE contract_mail SET generation=generation+1,attempts=0,window_start=NULL,
    next_at=?,updated_at=?,last_error=NULL WHERE order_id=? AND state='pending' AND provider_id IS NULL`)
    .bind(now,now,id).run();
}

function resolveMail(id:string,summary:DeliverySummary,input:Decision){
  const issue=input.action.endsWith('_issue');
  const job=issue?summary.issue:summary.contract;
  const dismiss=input.action.startsWith('dismiss_');
  if(!job||!(dismiss?job.canDismiss:job.canRetry))throw stale();
  if(job.uncertain&&!input.providerChecked)throw new HttpError(409,'Сначала проверьте результат у почтового сервиса.');
  const table=issue?'review_issue_mail':'contract_mail';
  const filter=issue?' AND number=?':'';
  const args=issue?[id,job.number!]:[id];
  const now=Date.now();
  const update=dismiss
    ? `state='accepted',last_error=NULL,updated_at=?${issue?'':',attachment=NULL'}`
    : `state='pending',attempts=0,window_start=NULL,last_error=NULL,generation=generation+1,next_at=0,updated_at=?`;
  const result=env.DB.prepare(`UPDATE ${table} SET ${update} WHERE order_id=?${filter}
    AND provider_id IS NULL AND state IN ('pending','failed','sending')`).bind(now,...args).run();
  if(!result.meta.changes)throw stale();
}

export function changeDelivery(id:string,actor:string,input:Decision){
  const db=env.DB;
  const result=db.writeTransaction(()=>{
    if(!adminRoles(actor).admin)throw new HttpError(403,'Нужны права администратора.');
    const {row,summary}=scope(id);
    const digest=hash(id,actor,input);
    if(duplicate(input.requestId,digest))return summary;
    if(input.version!==summary.version)throw stale();
    if(input.action==='hold'){
      if(!summary.canHold)throw stale();
      pause(id,null);
    }else{
      db.prepare('INSERT OR IGNORE INTO delivery_controls(order_id) VALUES(?)').bind(id).run();
      if(input.action==='resume'){
        if(!summary.canResume)throw stale();
        const corrected=db.prepare('SELECT 1 FROM delivery_controls WHERE order_id=? AND original_email IS NOT NULL').bind(id).first();
        if(corrected&&activeCustomer(row.contact!)!==row.account)throw mismatch();
        db.prepare('UPDATE delivery_controls SET held=0 WHERE order_id=?').bind(id).run();
      }else if(input.action==='correct'){
        if(!summary.canCorrect||!input.email)throw stale();
        correctAddress(id,row,input.email);
      }else resolveMail(id,summary,input);
      db.prepare('UPDATE delivery_controls SET version=version+1 WHERE order_id=?').bind(id).run();
    }
    audit(id,input.requestId,digest,actor,input.action,input.reason);
    return deliverySummary(id);
  });
  if(!result.held){
    kickContractMail();kickIssueMail();kickConsultationMail();
  }
  return result;
}
