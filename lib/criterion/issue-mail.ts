import {deliveryAllowed,keySuffix} from './delivery-policy';
import {pausedSql,serviceAccessSql} from './refund-access';
import {createHash} from 'node:crypto';
import {getDatabase,isProbeDatabase} from '../../db/sqlite.mjs';
import {diagnostic} from '../diagnostics.mjs';
import {AppError,HttpError} from './app-error';
import {mailReady,sendMail,type MailConfig} from './mail';
import {recipientForOrder} from './review-approval';

type DB=ReturnType<typeof getDatabase>;
type Files={docx:Uint8Array;pdf:Uint8Array;docx_hash:string;pdf_hash:string};
type Job=Pick<Files,'docx'|'pdf'>&{generation:number;orderId:string;number:number;email:string;attempt:number;createdAt:number};
const mailType='issue';
const retryDelays=[30_000,120_000,600_000,3_600_000,4*3_600_000];
const leaseMs=60_000;
// The mail provider deduplicates a key for 24 hours.
const maxAge=23*3_600_000;

// Only the latest published issue is eligible. A new draft or an approval
// without its published pair does not replace an earlier delivery.
function recipient(db:DB,orderId:string,number:number) {
  const approval=db.prepare(`SELECT a.recipient FROM review_issues i
    JOIN review_approvals a ON a.order_id=i.order_id AND a.number=i.number
    JOIN order_reviews r ON r.order_id=i.order_id AND r.reviewer_id=a.reviewer_id
    JOIN payment_orders p ON p.id=i.order_id
    WHERE i.order_id=? AND i.number=? AND a.confirmed_at IS NOT NULL
      AND p.is_test=0 AND ${serviceAccessSql('review')}
      AND NOT EXISTS (SELECT 1 FROM review_issues newer WHERE newer.order_id=i.order_id AND newer.number>i.number)`)
    .bind(orderId,number).first<{recipient:string}>();
  if(!approval?.recipient)return;
  try {
    if(recipientForOrder(orderId)===approval.recipient)return approval.recipient;
  } catch(error) {
    // A changed contact cancels delivery. Database errors must remain recoverable.
    if(!(error instanceof HttpError))throw error;
  }
}

// Called after the pair is persisted, inside the publication transaction.
// Cancel obsolete retries even if the new issue itself cannot be mailed.
export function queueIssueMail(orderId:string,number:number,now:number) {
  if(isProbeDatabase())return;
  const db=getDatabase();
  db.prepare(`UPDATE review_issue_mail SET state='cancelled',updated_at=?
    WHERE order_id=? AND number<? AND state IN ('pending','sending')
      AND EXISTS (SELECT 1 FROM review_issues WHERE order_id=? AND number=?)`)
    .bind(now,orderId,number,orderId,number).run();
  if(!recipient(db,orderId,number))return;
  db.prepare(`INSERT INTO review_issue_mail(order_id,number,state,next_at,created_at,updated_at)
    VALUES (?,?,'pending',?,?,?) ON CONFLICT(order_id,number) DO NOTHING`)
    .bind(orderId,number,now,now,now).run();
}

function intact(bytes:Uint8Array,hash:string,magic:string) {
  return bytes instanceof Uint8Array && Buffer.from(bytes.subarray(0,magic.length)).toString('latin1')===magic &&
    createHash('sha256').update(bytes).digest('hex')===hash;
}

const notPaused=`${deliveryAllowed('review_issue_mail.order_id')} AND NOT EXISTS(SELECT 1 FROM payment_orders p WHERE p.id=review_issue_mail.order_id AND ${pausedSql()})`;
function claim(db:DB,now:number):Job|'skip'|null {
  return db.writeTransaction(()=>{
    const next=db.prepare(`SELECT order_id,number,attempts,generation,state,last_error,coalesce(window_start,created_at) AS created_at FROM review_issue_mail
      WHERE state IN ('pending','sending') AND next_at<=? AND ${notPaused} ORDER BY next_at,order_id,number LIMIT 1`)
      .bind(now).first<{order_id:string;number:number;attempts:number;generation:number;created_at:number;state:string;last_error:string|null}>();
    if(!next)return null;
    const {order_id:orderId,number}=next;
    function stop(error:string|null) {
      db.prepare(`UPDATE review_issue_mail SET state=?,last_error=?,updated_at=? WHERE order_id=? AND number=?`)
        .bind(error?'failed':'cancelled',error,now,orderId,number).run();
      return 'skip' as const;
    }
    const email=recipient(db,orderId,number);
    if(!email)return stop(null);
    const started=next.attempts===0?now:next.created_at;
    if(started<=now-maxAge || next.attempts>retryDelays.length)
      return stop(next.state==='sending'||next.last_error==='MAIL_OUTCOME_UNKNOWN'?'MAIL_OUTCOME_UNKNOWN':'RETRY_LIMIT');
    // Never regenerate from the current document, draft, or current stamp.
    const files=db.prepare(`SELECT docx,pdf,docx_hash,pdf_hash FROM review_issues WHERE order_id=? AND number=?`)
      .bind(orderId,number).first<Files>();
    if(!files || !intact(files.docx,files.docx_hash,'PK\x03\x04') || !intact(files.pdf,files.pdf_hash,'%PDF-'))
      return stop('DOCUMENT_INVALID');
    db.prepare(`UPDATE review_issue_mail SET state='sending',attempts=attempts+1,next_at=?,updated_at=?,window_start=?,
      last_error=CASE WHEN state='sending' THEN 'MAIL_OUTCOME_UNKNOWN' ELSE last_error END
      WHERE order_id=? AND number=?`).bind(now+leaseMs,now,started,orderId,number).run();
    return {orderId,generation:next.generation,number,email,docx:files.docx,pdf:files.pdf,attempt:next.attempts+1,createdAt:started};
  });
}

async function deliver(db:DB,job:Job,config:MailConfig) {
  const started=performance.now();
  diagnostic('mail.send_started',{mailType});
  const name='criterion-R'+job.number;
  let providerId:string;
  try {
    providerId=await sendMail(config,job.email,{
      subject:'Проверенный договор — Criterion',
      text:'Проверка завершена. Во вложении договор в Word и PDF с изображениями печати и подписи.\n\nКомплект №'+job.number+'.\n\nCriterion',
      attachments:[
        {filename:name+'.docx',content:Buffer.from(job.docx).toString('base64')},
        {filename:name+'.pdf',content:Buffer.from(job.pdf).toString('base64')},
      ],
    },'criterion-issue-'+job.orderId+'-'+job.number+keySuffix(job.generation));
  } catch(error) {
    const rejected=error instanceof AppError && error.code==='MAIL_PROVIDER_REJECTED';
    const upstreamStatus=error instanceof AppError?error.upstreamStatus:undefined;
    const code=rejected?'MAIL_PROVIDER_REJECTED':'MAIL_OUTCOME_UNKNOWN';
    const now=Date.now(),delay=retryDelays[job.attempt-1];
    const retry=(!rejected||upstreamStatus===429) && delay!==undefined && now+delay<job.createdAt+maxAge;
    db.prepare(`UPDATE review_issue_mail SET state=?,last_error=CASE WHEN last_error='MAIL_OUTCOME_UNKNOWN' THEN last_error ELSE ? END,updated_at=?,next_at=?
      WHERE order_id=? AND number=? AND state='sending' AND attempts=? AND generation=?`)
      .bind(retry?'pending':'failed',code,now,now+(delay??0),job.orderId,job.number,job.attempt,job.generation).run();
    diagnostic(rejected?'mail.provider_rejected':'mail.outcome_unknown',{
      mailType,status:rejected?'PROVIDER_REJECTED':'OUTCOME_UNKNOWN',errorCode:code,upstreamStatus,
      durationMs:Math.round(performance.now()-started),
    },'error');
    return;
  }
  // An in-flight email cannot be recalled. Keep its receipt without reversing
  // a cancellation or overwriting another worker's newer claim.
  db.prepare(`UPDATE review_issue_mail SET state=CASE WHEN state='cancelled' THEN state ELSE 'accepted' END,
    provider_id=?,last_error=NULL,updated_at=?
    WHERE order_id=? AND number=? AND state IN ('sending','cancelled') AND attempts=? AND generation=?`)
    .bind(providerId,Date.now(),job.orderId,job.number,job.attempt,job.generation).run();
  diagnostic('mail.provider_accepted',{mailType,status:'PROVIDER_ACCEPTED',providerMessageId:providerId,
    durationMs:Math.round(performance.now()-started)});
}

async function flush() {
  const db=getDatabase();
  const config=process.env as MailConfig;
  const now=Date.now();
  if(!mailReady(config)){
    if(db.prepare(`SELECT 1 FROM review_issue_mail WHERE state IN ('pending','sending') AND created_at<=? AND ${notPaused} LIMIT 1`).bind(now-maxAge).first()){
      db.prepare(`UPDATE review_issue_mail SET state='failed',last_error=CASE WHEN state='sending' OR last_error='MAIL_OUTCOME_UNKNOWN' THEN 'MAIL_OUTCOME_UNKNOWN' ELSE 'MAIL_CONFIG_INVALID' END,updated_at=?
        WHERE state IN ('pending','sending') AND created_at<=? AND ${notPaused}`).bind(now,now-maxAge).run();
      diagnostic('mail.send_skipped',{mailType,status:'CONFIG_INVALID',errorCode:'MAIL_CONFIG_INVALID'},'warn');
    }
    return;
  }
  if(!db.prepare(`SELECT 1 FROM review_issue_mail WHERE state IN ('pending','sending') AND next_at<=? AND ${notPaused} LIMIT 1`).bind(now).first())return;
  for(let n=0;n<10;n++){
    const job=claim(db,Date.now());
    if(!job)break;
    if(job!=='skip')await deliver(db,job,config);
  }
}

// Trigger only after commit. The interval recovers pending retries and abandoned leases.
let busy=false;
export function kickIssueMail() {
  if(busy||isProbeDatabase())return;
  busy=true;
  void flush().catch(()=>{
    diagnostic('mail.outcome_unknown',{mailType,status:'OUTCOME_UNKNOWN',errorCode:'MAIL_OUTCOME_UNKNOWN'},'error');
  }).finally(()=>{busy=false});
}

let timer:ReturnType<typeof setInterval>|undefined;
export function startIssueMail() {
  if(timer || isProbeDatabase() || (!process.env.DATABASE_PATH && process.env.NODE_ENV==='production'))return;
  timer=setInterval(kickIssueMail,15_000);
  timer.unref();
  kickIssueMail();
}
