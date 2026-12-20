import {createHash} from 'node:crypto';
import {getDatabase,isProbeDatabase} from '../../db/sqlite.mjs';
import {activeReviewer} from './admin-access';
import {HttpError} from './app-error';
import {reminderDay} from './deadline-notices';
import {deliveryAllowed} from './delivery-policy';
import {mailReady,type MailConfig} from './mail';
import {pausedSql} from './refund-access';
import {recipientForOrder} from './review-approval';
import {completedSql} from './signature-status';

type DB=ReturnType<typeof getDatabase>;
type Last={state:string;at:number};
type Reason='hold'|'test'|'disabled'|'recipient'|'cooldown'|'pending'|'early';
export type HandoffStatus={canRemind:boolean;availableAt?:number;last?:Last;reason?:Reason};
type Target={email:string;message:{subject:string;text:string};fingerprint:string};
export type HandoffJob={kind:'manual';id:string;requestId:string;attempt:number;created:number}&Target;
const unavailable=()=>new HttpError(409,'Заказ изменился. Обновите карточку и проверьте статус передачи.');

// This selector is used by the task, by the command and again before each
// provider request. A browser cannot supply an address, text or due date.
function target(db:DB,id:string,actor:string,now:number,config:MailConfig):Target|Reason|undefined{
  const row=db.prepare(`SELECT r.due_at,p.is_test,p.owner,coalesce(c.account_id,p.owner) AS customer,
    NOT ${deliveryAllowed('p.id')} AS held,
    EXISTS(SELECT 1 FROM documents d WHERE d.id=p.document_id AND d.owner=p.owner
      AND d.billing_state='paid' AND d.is_test=0) AS hasDocument
    FROM order_reviews r JOIN payment_orders p ON p.id=r.order_id
    LEFT JOIN checkout_emails c ON c.order_id=p.id
    WHERE r.order_id=? AND r.state='waiting' AND r.snapshot IS NULL AND r.reviewer_id IS NULL
      AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED') AND NOT ${pausedSql()} AND NOT ${completedSql}
      AND json_extract(p.package_snapshot,'$.id') IN ('video','consultation')
      AND json_extract(p.package_snapshot,'$.signature')=1`).bind(id)
    .first<{due_at:number;is_test:number;owner:string;customer:string;held:number;hasDocument:number}>();
  if(!row||!activeReviewer(actor))return;
  if(row.is_test||isProbeDatabase())return 'test';
  if(row.due_at>now)return 'early';
  if(row.held)return 'hold';
  if(!mailReady(config)||process.env.CRITERION_DEADLINE_REMINDERS_ENABLED==='false')return 'disabled';
  if(!row.hasDocument||row.owner===actor||row.customer===actor)return 'recipient';
  let email:string;
  try{email=recipientForOrder(id);}
  catch(error){if(error instanceof HttpError)return 'recipient';throw error;}
  const message={
    subject:'Выберите версию договора для проверки в Criterion',
    text:[
      'Проверка уже оплачена. Первоначальный срок прошёл, но заказ остаётся открытым. Повторно платить не нужно.',
      'Войдите с адресом, на который пришло это письмо. В «Моих документах» выберите «Нужна версия», откройте договор, проверьте редакцию и нажмите «Отправить Андрею».',
      'Текст станет доступен Андрею только после вашего подтверждения.',
      new URL('/documents',config.AUTH_PUBLIC_URL).href,
    ].join('\n\n'),
  };
  const fingerprint=createHash('sha256').update(JSON.stringify([id,email,config.EMAIL_FROM,
    config.EMAIL_REPLY_TO?.trim(),message])).digest('hex');
  return {email,message,fingerprint};
}

// The cooldown is rolling, including automated customer messages. Internal
// warnings addressed to the reviewer do not consume the customer's allowance.
function lastContact(db:DB,id:string){
  return db.prepare(`SELECT state,CASE WHEN state='cancelled' THEN created_at ELSE max(created_at,updated_at) END AS at
    FROM (
      SELECT state,created_at,updated_at FROM handoff_reminders WHERE order_id=?
      UNION ALL SELECT state,created_at,updated_at FROM deadline_reminders
        WHERE order_id=? AND kind IN ('customer_day','customer_soon')
    ) ORDER BY at DESC LIMIT 1`).bind(id,id).first<Last>()??undefined;
}

function status(ready:Target|Reason,last:Last|undefined,now:number):HandoffStatus{
  const availableAt=last?last.at+reminderDay:0;
  if(typeof ready==='string')return {canRemind:false,reason:ready,last};
  if(last&&availableAt>now)return {canRemind:false,last,availableAt,
    reason:['pending','sending'].includes(last.state)?'pending':'cooldown'};
  return {canRemind:true,last};
}

export function handoffStatus(id:string,actor:string,now:number){
  const db=getDatabase(),ready=target(db,id,actor,now,process.env as MailConfig);
  return ready?status(ready,lastContact(db,id),now):undefined;
}

export function queueHandoff(id:string,actor:string,requestId:string){
  const db=getDatabase();
  db.writeTransaction(()=>{
    if(!activeReviewer(actor))throw new HttpError(403,'Напомнить клиенту может только назначенный проверяющий.');
    const duplicate=db.prepare('SELECT order_id,actor FROM handoff_reminders WHERE request_id=?')
      .bind(requestId).first<{order_id:string;actor:string}>();
    if(duplicate){
      if(duplicate.actor===actor&&duplicate.order_id===id)return;
      throw unavailable();
    }
    const now=Date.now(),ready=target(db,id,actor,now,process.env as MailConfig);
    if(!ready||typeof ready==='string')throw unavailable();
    if(!status(ready,lastContact(db,id),now).canRemind)
      throw new HttpError(429,'Клиенту уже направили напоминание. Повтор возможен через 24 часа.');
    // A worker might have been offline for a full day. Never revive that job.
    db.prepare(`UPDATE handoff_reminders SET state='cancelled',updated_at=?
      WHERE order_id=? AND state IN ('sending','pending') AND created_at<=?`).bind(now,id,now-reminderDay).run();
    db.prepare(`INSERT INTO handoff_reminders(request_id,order_id,actor,created_at,updated_at,next_at,state,fingerprint)
      VALUES (?,?,?,?,?,?,'pending',?)`).bind(requestId,id,actor,now,now,now,ready.fingerprint).run();
    db.prepare(`INSERT INTO order_service_events(id,order_id,actor,action,created_at)
      VALUES(?,?,?,'handoff_reminder',?)`).bind(crypto.randomUUID(),id,actor,now).run();
  });
}

export function claimHandoff(db:DB,config:MailConfig,requestId:string,limits:{leaseMs:number;maxAge:number;retries:number}):HandoffJob|undefined{
  return db.writeTransaction(()=>{
    const now=Date.now();
    const job=db.prepare(`SELECT order_id AS id,actor,fingerprint,attempts,created_at AS created
      FROM handoff_reminders WHERE request_id=? AND state IN ('pending','sending') AND next_at<=?`)
      .bind(requestId,now).first<{id:string;actor:string;fingerprint:string;attempts:number;created:number}>();
    if(!job)return;
    const ready=target(db,job.id,job.actor,now,config);
    if(!ready||typeof ready==='string'||ready.fingerprint!==job.fingerprint||
      job.attempts>limits.retries||job.created+limits.maxAge<=now){
      db.prepare("UPDATE handoff_reminders SET state='cancelled',updated_at=? WHERE request_id=?").bind(now,requestId).run();
      return;
    }
    db.prepare(`UPDATE handoff_reminders SET attempts=attempts+1,state='sending',next_at=?,updated_at=?
      WHERE request_id=?`).bind(now+limits.leaseMs,now,requestId).run();
    return {...ready,id:job.id,requestId,kind:'manual' as const,created:job.created,attempt:job.attempts+1};
  });
}
