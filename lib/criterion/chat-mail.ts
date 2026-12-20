import {z} from 'zod';
import {getDatabase,isProbeDatabase} from '../../db/sqlite.mjs';
import {diagnostic} from '../diagnostics.mjs';
import {AppError} from './app-error';
import {mailReady,sendMail,type MailConfig} from './mail';
import {pausedSql,serviceAccessSql} from './refund-access';
import {calendarHash} from './calendar-client';
import {completedSql} from './signature-status';
import {activeReviewer} from './admin-access';

type DB = ReturnType<typeof getDatabase>;
type Job = {orderId:string;seq:number;attempt:number;createdAt:number;email:string;late:boolean;calendar:boolean};
const mailType='chat';
const address=z.string().email().max(254);
const retryDelays=[30_000,120_000,600_000,3_600_000,4*3_600_000];
const leaseMs=60_000;
// Finish all retries within the provider's 24-hour idempotency window.
const maxAge=23*3_600_000;

// Neither the outbox nor the email needs a copy of the message or the customer's details.
// A completed or refunded order can still have an active conversation.
function recipient(db:DB,orderId:string,seq:number,enqueue=false) {
  const row=db.prepare(`SELECT r.reviewer_id,a.email,m.author,m.kind
    FROM order_messages m JOIN order_reviews r ON r.order_id=m.order_id
    JOIN payment_orders p ON p.id=m.order_id
    JOIN accounts a ON a.id=r.reviewer_id AND a.status='active' AND a.email_verified_at IS NOT NULL
    WHERE m.order_id=? AND m.seq=? AND p.is_test=0
      AND (m.author='customer' OR (m.author='system' AND m.kind='submitted' AND r.state='submitted'
        AND r.submitted_at>=r.due_at AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED')
        AND NOT ${pausedSql()} AND NOT ${completedSql})
        OR (m.author='system' AND m.kind='booking_pending' AND ${serviceAccessSql('consultation')}))
      AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED') AND p.owner<>r.reviewer_id
      AND r.state IN ('submitted','working','issued')`)
    .bind(orderId,seq).first<{reviewer_id:string;email:string;author:string;kind:string}>();
  if(!row || !activeReviewer(row.reviewer_id) || !address.safeParse(row.email).success)return;
  const late=row.author==='system'&&row.kind==='submitted';
  if(late&&process.env.CRITERION_DEADLINE_REMINDERS_ENABLED==='false')return;
  const calendar=row.author==='system'&&row.kind==='booking_pending';
  if(calendar){
    const hash=calendarHash();
    // Drop an old alert if the calendar recovered or a newer warning replaced it.
    if(!hash||(!enqueue&&!db.prepare(`SELECT 1 FROM calendar_jobs j WHERE j.order_id=? AND j.calendar_hash=?
        AND (j.state IN ('pending','conflict') OR (j.state='synced' AND j.meet='failed'))
        AND NOT EXISTS(SELECT 1 FROM order_messages m WHERE m.order_id=j.order_id AND m.seq>?
          AND m.author='system' AND m.kind IN ('booking_pending','booked','rescheduled','cancelled','no_show','manual_review','complete'))`)
        .bind(orderId,hash,seq).first()))return;
  }
  return {email:row.email,late,calendar};
}

// Enqueue atomically with the message or system event. No HTTP here.
export function queueChatMail(orderId:string,seq:number,now:number) {
  if(isProbeDatabase())return;
  const db=getDatabase();
  if(!recipient(db,orderId,seq,true))return;
  db.prepare(`INSERT INTO order_chat_mail(order_id,seq,state,next_at,created_at,updated_at)
    VALUES (?,?,'pending',?,?,?) ON CONFLICT(order_id,seq) DO NOTHING`)
    .bind(orderId,seq,now,now,now).run();
}

function claim(db:DB,now:number):Job|'skip'|null {
  return db.writeTransaction(()=>{
    const next=db.prepare(`SELECT order_id,seq,attempts,created_at FROM order_chat_mail
      WHERE state IN ('pending','sending') AND next_at<=? ORDER BY next_at,order_id,seq LIMIT 1`)
      .bind(now).first<{order_id:string;seq:number;attempts:number;created_at:number}>();
    if(!next)return null;
    const {order_id:orderId,seq}=next;
    if(next.created_at<=now-maxAge || next.attempts>retryDelays.length) {
      db.prepare(`UPDATE order_chat_mail SET state='failed',last_error='RETRY_LIMIT',updated_at=?
        WHERE order_id=? AND seq=?`).bind(now,orderId,seq).run();
      return 'skip' as const;
    }
    // Resolve the current assignment, role and verified address again on every attempt.
    const to=recipient(db,orderId,seq);
    if(!to) {
      db.prepare(`UPDATE order_chat_mail SET state='cancelled',last_error=NULL,updated_at=?
        WHERE order_id=? AND seq=?`).bind(now,orderId,seq).run();
      return 'skip' as const;
    }
    db.prepare(`UPDATE order_chat_mail SET state='sending',attempts=attempts+1,next_at=?,updated_at=?
      WHERE order_id=? AND seq=?`).bind(now+leaseMs,now,orderId,seq).run();
    return {orderId,seq,...to,attempt:next.attempts+1,createdAt:next.created_at};
  });
}

async function deliver(db:DB,job:Job,config:MailConfig) {
  const started=performance.now();
  diagnostic('mail.send_started',{mailType});
  let providerId:string;
  try {
    const link=new URL('/admin?tab=tasks&task='+encodeURIComponent(job.orderId),config.AUTH_PUBLIC_URL);
    providerId=await sendMail(config,job.email,job.calendar?{
      subject:'Проверьте запись на консультацию в Criterion',
      text:'Требуется сверка с Google Calendar. Откройте заказ и проверьте состояние встречи.\n\nОткрыть задачу в Criterion\n'+link.href,
    }:job.late?{
      subject:'Клиент передал версию после срока в Criterion',
      text:'Клиент подтвердил выбор версии. Заказ вернулся в рабочую очередь с исходным сроком.\n\nОткрыть задачу в Criterion\n'+link.href,
    }:{
      subject:'Новое сообщение в Criterion',
      text:'Клиент написал в чате заказа.\n\nОткрыть задачу в Criterion\n'+link.href,
    },'criterion-chat-'+job.orderId+'-'+job.seq);
  } catch(error) {
    const rejected=error instanceof AppError && error.code==='MAIL_PROVIDER_REJECTED';
    const upstreamStatus=error instanceof AppError?error.upstreamStatus:undefined;
    const code=rejected?'MAIL_PROVIDER_REJECTED':'MAIL_OUTCOME_UNKNOWN';
    const now=Date.now(),delay=retryDelays[job.attempt-1];
    const retry=(!rejected||upstreamStatus===429) && delay!==undefined && now+delay<job.createdAt+maxAge;
    db.prepare(`UPDATE order_chat_mail SET state=?,last_error=?,updated_at=?,next_at=?
      WHERE order_id=? AND seq=? AND state='sending' AND attempts=?`)
      .bind(retry?'pending':'failed',code,now,now+(delay??0),job.orderId,job.seq,job.attempt).run();
    diagnostic(rejected?'mail.provider_rejected':'mail.outcome_unknown',{
      mailType,status:rejected?'PROVIDER_REJECTED':'OUTCOME_UNKNOWN',errorCode:code,upstreamStatus,
      durationMs:Math.round(performance.now()-started),
    },'error');
    return;
  }
  // An expired lease must never let a stale worker overwrite a newer claim.
  db.prepare(`UPDATE order_chat_mail SET state='accepted',provider_id=?,last_error=NULL,updated_at=?
    WHERE order_id=? AND seq=? AND state='sending' AND attempts=?`)
    .bind(providerId,Date.now(),job.orderId,job.seq,job.attempt).run();
  diagnostic('mail.provider_accepted',{mailType,status:'PROVIDER_ACCEPTED',providerMessageId:providerId,
    durationMs:Math.round(performance.now()-started)});
}

async function flush() {
  const db=getDatabase();
  const config=process.env as MailConfig;
  const now=Date.now();
  if(!mailReady(config)){
    if(db.prepare(`SELECT 1 FROM order_chat_mail WHERE state IN ('pending','sending') AND created_at<=? LIMIT 1`).bind(now-maxAge).first()){
      db.prepare(`UPDATE order_chat_mail SET state='failed',last_error='MAIL_CONFIG_INVALID',updated_at=?
        WHERE state IN ('pending','sending') AND created_at<=?`).bind(now,now-maxAge).run();
      diagnostic('mail.send_skipped',{mailType,status:'CONFIG_INVALID',errorCode:'MAIL_CONFIG_INVALID'},'warn');
    }
    return;
  }
  if(!db.prepare(`SELECT 1 FROM order_chat_mail WHERE state IN ('pending','sending') AND next_at<=? LIMIT 1`).bind(now).first())return;
  for(let n=0;n<10;n++){
    const job=claim(db,Date.now());
    if(!job)break;
    if(job!=='skip')await deliver(db,job,config);
  }
}

// Kick only after commit. A periodic sweep recovers abandoned leases and delayed retries.
let busy=false;
export function kickChatMail() {
  if(busy||isProbeDatabase())return;
  busy=true;
  void flush().catch(()=>{
    diagnostic('mail.outcome_unknown',{mailType,status:'OUTCOME_UNKNOWN',errorCode:'MAIL_OUTCOME_UNKNOWN'},'error');
  }).finally(()=>{busy=false});
}

let timer:ReturnType<typeof setInterval>|undefined;
export function startChatMail() {
  if(timer || isProbeDatabase() || (!process.env.DATABASE_PATH && process.env.NODE_ENV==='production'))return;
  timer=setInterval(kickChatMail,15_000);
  timer.unref();
  kickChatMail();
}
