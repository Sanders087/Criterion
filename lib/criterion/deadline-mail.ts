import {createHash} from 'node:crypto';
import {z} from 'zod';
import {getDatabase,isProbeDatabase} from '../../db/sqlite.mjs';
import {diagnostic} from '../diagnostics.mjs';
import {activeReviewer,configuredReviewer} from './admin-access';
import {AppError} from './app-error';
import {googleHours,googleMode} from './calendar-client';
import {availability} from './consultation-booking';
import {calendarEnabled} from './schedule-store';
import {deadlineWarningMs} from './deadlines';
import {deadlineNotice,reminderDay,thresholds,type ReminderKind,type CustomerAction} from './deadline-notices';
import {claimHandoff,type HandoffJob} from './handoff-mail';
import {deliveryAllowed} from './delivery-policy';
import {mailReady,sendMail,type MailConfig} from './mail';
import {recipientForOrder} from './review-approval';
import {completedSql,needsConsultationSql} from './signature-status';
import {pausedSql} from './refund-access';

type DB=ReturnType<typeof getDatabase>;
type Candidate={id:string;paid:number;due:number};
type Order=Candidate & {
  reviewer:string|null;owner:string;customer:string;waiting:number;consultation:number;
  status:string;appointment:string|null;held:number;hasDocument:number;
};
type Receipt={state:string;attempts:number;next_at:number;created_at:number;fingerprint:string};
type Job={id:string;kind:ReminderKind;email:string;message:{subject:string;text:string};attempt:number;created:number};
const mailType='deadline';
const delays=[30_000,120_000,600_000,3_600_000,4*3_600_000];
const maxAge=23*3_600_000,leaseMs=60_000,batch=10,page=64;
const address=z.string().email().max(254);
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

const active=`p.is_test=0 AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED') AND NOT ${pausedSql()}
  AND json_extract(p.package_snapshot,'$.id') IN ('video','consultation')
  AND NOT ${completedSql}`;
const source='FROM order_reviews r JOIN payment_orders p ON p.id=r.order_id';

type Hours=Awaited<ReturnType<typeof googleHours>>;
function customerAction(order:Order,now:number,hours:Hours):CustomerAction|undefined {
  if(!order.hasDocument)return;
  if(order.waiting)return 'version';
  if(!order.consultation)return;
  if(order.status==='offered')return Date.parse(order.appointment??'')>now?'confirm':undefined;
  if(!calendarEnabled()||!['pending','cancelled','no_show'].includes(order.status))return;
  // Reuse the same permissions, availability, conflicts and 24h minimum as the chat.
  try{
    const choice=availability(order.id,order.owner,hours);
    if(!choice.slots.length)return;
    if(order.status==='no_show')return choice.freeRescheduleAvailable?'rebook':undefined;
    if(!choice.booking)return 'book';
  }catch(error){
    if(!(error instanceof AppError))throw error;
  }
}

function prepare(db:DB,config:MailConfig,order:Order,kind:ReminderKind,now:number,hours:Hours){
  const reviewer=order.waiting?configuredReviewer():order.reviewer;
  if(!reviewer||order.customer===reviewer||order.owner===reviewer||!activeReviewer(reviewer))return;
  const customer=kind.startsWith('customer_');
  const action=customer?customerAction(order,now,hours):undefined;
  const message=deadlineNotice(config.AUTH_PUBLIC_URL!,kind,order.id,order.due,action);
  if(!message)return;
  const staff=db.prepare('SELECT email FROM accounts WHERE id=?').bind(reviewer).first<{email:string}>();
  if(!staff||!address.safeParse(staff.email).success)return;
  let email=staff.email;
  if(customer){
    try{email=recipientForOrder(order.id);}
    catch(error){if(error instanceof AppError)return;throw error;}
    if(email.toLowerCase()===staff.email.toLowerCase())return;
  }
  // An ambiguous retry must never reuse a provider key for a new mailbox or body.
  const fingerprint=hash([email,config.EMAIL_FROM,config.EMAIL_REPLY_TO?.trim(),message]);
  return {email,message,fingerprint};
}

// Claims run in a short SQLite transaction. No network call or user text in the queue.
function claim(db:DB,config:MailConfig,id:string,kind:ReminderKind,hours:Hours):Job|undefined{
  return db.writeTransaction(()=>{
    const now=Date.now();
    const previous=db.prepare('SELECT * FROM deadline_reminders WHERE order_id=? AND kind=?')
      .bind(id,kind).first<Receipt>();
    if(previous&&(!['pending','sending'].includes(previous.state)||previous.next_at>now))return;
    const stop=(failed=false)=>{
      if(previous)db.prepare(`UPDATE deadline_reminders SET state=?,last_error=?,updated_at=?
        WHERE order_id=? AND kind=?`).bind(failed?'failed':'cancelled',failed?'RETRY_LIMIT':null,now,id,kind).run();
    };
    if(previous&&(previous.attempts>delays.length||previous.created_at+maxAge<=now))return stop(true);
    const order=db.prepare(`SELECT p.id,r.paid_at AS paid,r.due_at AS due,r.reviewer_id AS reviewer,
      r.state='waiting' AS waiting,p.owner,coalesce(c.account_id,p.owner) AS customer,
      p.consultation_status AS status,p.consultation_at AS appointment,${needsConsultationSql} AS consultation,
      NOT ${deliveryAllowed('p.id')} AS held,
      EXISTS(SELECT 1 FROM documents d WHERE d.id=p.document_id AND d.owner=p.owner
        AND d.is_test=0 AND d.billing_state='paid') AS hasDocument
      ${source} LEFT JOIN checkout_emails c ON c.order_id=p.id
      WHERE r.order_id=? AND ${active}`).bind(id).first<Order>();
    if(!order||!thresholds(order.paid,order.due,now).includes(kind))return stop();
    // A late submission gets its own actionable notice. Do not send a
    // catch-up overdue alert alongside it if a worker was offline.
    if(kind==='reviewer_overdue'&&db.prepare(`SELECT 1 FROM order_chat_mail n
      JOIN order_messages m USING(order_id,seq) WHERE n.order_id=? AND m.kind='submitted'
      AND m.author='system' AND n.state IN ('pending','sending','accepted') LIMIT 1`).bind(id).first())return stop();
    if(order.held){
      if(previous)db.prepare(`UPDATE deadline_reminders SET state='pending',next_at=?,updated_at=?
        WHERE order_id=? AND kind=?`).bind(now+leaseMs,now,id,kind).run();
      return;
    }
    if(!hours&&googleMode()&&kind.startsWith('customer_')&&order.consultation&&!order.waiting&&order.status!=='offered')return;
    const mail=prepare(db,config,order,kind,now,hours);
    if(!mail||(previous&&mail.fingerprint!==previous.fingerprint))return stop();
    const attempt=(previous?.attempts??0)+1;
    db.prepare(`INSERT INTO deadline_reminders(order_id,kind,state,attempts,next_at,created_at,updated_at,fingerprint)
      VALUES (?,?,'sending',?,?,?,?,?) ON CONFLICT(order_id,kind) DO UPDATE SET
      attempts=excluded.attempts,state='sending',next_at=excluded.next_at,updated_at=excluded.updated_at`)
      .bind(id,kind,attempt,now+leaseMs,now,now,mail.fingerprint).run();
    return {id,kind,email:mail.email,message:mail.message,attempt,created:previous?.created_at??now};
  });
}

async function deliver(db:DB,config:MailConfig,job:Job|HandoffJob){
  const {id,kind,email,message,attempt}=job;
  const manual=job.kind==='manual';
  const table=manual?'handoff_reminders':'deadline_reminders';
  const field=manual?'request_id':'kind';
  const key=manual?job.requestId:kind;
  const providerKey=manual?'criterion-handoff-'+hash([id,key]):'criterion-deadline-'+hash([id,kind]);
  const started=performance.now();
  const elapsed=()=>Math.round(performance.now()-started);
  diagnostic('mail.send_started',{mailType});
  let providerId:string;
  try{
    providerId=await sendMail(config,email,message,providerKey);
  }catch(error){
    const rejected=error instanceof AppError&&error.code==='MAIL_PROVIDER_REJECTED';
    const upstreamStatus=error instanceof AppError?error.upstreamStatus:undefined;
    const code=rejected?'MAIL_PROVIDER_REJECTED':'MAIL_OUTCOME_UNKNOWN';
    const now=Date.now(),delay=delays[attempt-1];
    const retry=(!rejected||upstreamStatus===429)&&delay!==undefined&&now+delay<job.created+maxAge;
    db.prepare(`UPDATE ${table} SET state=?,last_error=?,updated_at=?,next_at=?
      WHERE order_id=? AND ${field}=? AND state='sending' AND attempts=?`)
      .bind(retry?'pending':'failed',code,now,now+(delay??0),id,key,attempt).run();
    diagnostic(rejected?'mail.provider_rejected':'mail.outcome_unknown',{mailType,
      status:rejected?'PROVIDER_REJECTED':'OUTCOME_UNKNOWN',errorCode:code,upstreamStatus,durationMs:elapsed()},'error');
    return;
  }
  db.prepare(`UPDATE ${table} SET state='accepted',provider_id=?,last_error=NULL,updated_at=?
    WHERE order_id=? AND ${field}=? AND state='sending' AND attempts=?`)
    .bind(providerId,Date.now(),id,key,attempt).run();
  diagnostic('mail.provider_accepted',{mailType,status:'PROVIDER_ACCEPTED',providerMessageId:providerId,durationMs:elapsed()});
}

// Keyset paging bounds each sweep. The cursor is only an optimisation: durable
// receipts, including leases abandoned by another process, are the source of truth.
let cursor:{due:number;id:string}|undefined;
async function sweep(config:MailConfig){
  const db=getDatabase(),now=Date.now();
  let sent=0;
  const manual=db.prepare(`SELECT request_id FROM handoff_reminders
    WHERE state IN ('pending','sending') AND next_at<=? ORDER BY next_at,request_id LIMIT ?`)
    .bind(now,batch).all().results as {request_id:string}[];
  for(const {request_id} of manual){
    const job=claimHandoff(db,config,request_id,{leaseMs,maxAge,retries:delays.length});
    if(job){await deliver(db,config,job);sent++;}
  }
  if(sent>=batch)return;
  let window:Promise<Hours>|undefined;
  const hours=(kind:ReminderKind)=>kind.startsWith('customer_')&&googleMode()?
    (window??=googleHours()):null;
  const retries=db.prepare(`SELECT order_id AS id,kind FROM deadline_reminders
    WHERE state IN ('pending','sending') AND next_at<=? ORDER BY next_at,order_id,kind LIMIT ?`)
    .bind(now,batch-sent).all().results as {id:string;kind:ReminderKind}[];
  for(const {id,kind} of retries){
    const job=claim(db,config,id,kind,await hours(kind));
    if(job){await deliver(db,config,job);sent++;}
  }
  if(sent>=batch||!activeReviewer(configuredReviewer()))return;
  const rows=db.prepare(`SELECT p.id,r.paid_at AS paid,r.due_at AS due,
      (SELECT group_concat(m.kind) FROM deadline_reminders m WHERE m.order_id=p.id) AS seen
    ${source}
    WHERE r.due_at>? AND (r.due_at,r.order_id)>(?,?) AND r.paid_at<=?
      AND (r.due_at<=? OR (r.paid_at<=? AND
        (r.state='waiting' OR (json_extract(p.package_snapshot,'$.id')='consultation' AND
          (p.consultation_status='offered' OR (? AND p.consultation_status IN ('pending','cancelled','no_show')))))))
      AND ${deliveryAllowed('p.id')} AND ${active}
    ORDER BY r.due_at,r.order_id LIMIT ?`)
    .bind(now-reminderDay,cursor?.due??0,cursor?.id??'',now,now+deadlineWarningMs,now-reminderDay,calendarEnabled()?1:0,page)
    .all().results as (Candidate & {seen:string|null})[];
  for(const row of rows){
    for(const kind of thresholds(row.paid,row.due,Date.now())){
      if(row.seen?.split(',').includes(kind))continue;
      if(sent>=batch)return;
      const job=claim(db,config,row.id,kind,await hours(kind));
      if(job){await deliver(db,config,job);sent++;}
    }
    cursor={due:row.due,id:row.id};
  }
  if(rows.length<page)cursor=undefined;
}

let timer:ReturnType<typeof setInterval>|undefined,busy=false;
export function kickDeadlineMail(){
  if(busy||isProbeDatabase()||process.env.CRITERION_DEADLINE_REMINDERS_ENABLED==='false')return;
  const config=process.env as MailConfig;
  if(!mailReady(config))return;
  busy=true;
  void sweep(config).catch(()=>{
    diagnostic('mail.outcome_unknown',{mailType,status:'OUTCOME_UNKNOWN',errorCode:'MAIL_OUTCOME_UNKNOWN'},'error');
  }).finally(()=>{busy=false;});
}

export function startDeadlineMail(){
  if(timer||isProbeDatabase()||process.env.CRITERION_DEADLINE_REMINDERS_ENABLED==='false'||
    (!process.env.DATABASE_PATH&&process.env.NODE_ENV==='production'))return;
  const config=process.env as MailConfig;
  if(!mailReady(config)){
    diagnostic('mail.send_skipped',{mailType,status:'CONFIG_INVALID',errorCode:'MAIL_CONFIG_INVALID'},'warn');
    return;
  }
  timer=setInterval(kickDeadlineMail,15_000);
  timer.unref();
  kickDeadlineMail();
}
