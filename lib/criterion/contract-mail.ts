import {deliveryAllowed,keySuffix} from './delivery-policy';
import {pausedSql,serviceAccessSql} from './refund-access';
import {getDatabase} from '../../db/sqlite.mjs';
import {diagnostic} from '../diagnostics.mjs';
import {createHash} from 'node:crypto';
import {AppError,HttpError} from './app-error';
import {docx} from './export';
import {mailReady,sendMail,type MailConfig} from './mail';
import type {Contract} from './domain';

type DB = ReturnType<typeof getDatabase>;
type Job = {generation:number; orderId:string; email:string; file:Uint8Array; attempt:number; createdAt:number};
const retryDelays = [30_000,120_000,600_000,3_600_000,4*3_600_000];
const leaseMs = 60_000;
// Stop before the provider's 24-hour deduplication window ends.
const maxAge = 23*3_600_000;

const checksum=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
function render(body:string){
  try{
    const source=JSON.parse(body) as Contract;
    if(typeof source.title==='string' && Array.isArray(source.sections) && source.sections.length)
      return docx(source);
  }catch{ /* no documents or provider details in errors */ }
  return null;
}

// Reserve only the final export, never interview messages, proposals or materials.
export function freezeCheckout(db:DB,id:string,revision:number) {
  const row=db.prepare(`SELECT d.id,d.body,d.revision FROM payment_orders p JOIN documents d
    ON d.id=p.document_id AND d.owner=p.owner WHERE p.id=? AND d.is_test=0 AND d.billing_state='unpaid'`)
    .bind(id).first<{id:string;body:string;revision:number}>();
  if(!row||row.revision!==revision)throw new HttpError(409,'Договор изменился. Обновите страницу и проверьте текст перед оплатой.');
  const bytes=render(row.body);
  if(!bytes)throw new HttpError(409,'Не удалось подготовить договор. Проверьте текст перед оплатой.');
  db.prepare('INSERT INTO checkout_documents(order_id,document_id,revision,sha256,attachment) VALUES(?,?,?,?,?)')
    .bind(id,row.id,row.revision,checksum(bytes),bytes).run();
}

// Run inside the same transaction that unlocks the real order. No HTTP here.
// Freeze the actual bytes: later edits, retries and deployments cannot alter them.
export function queuePaidWord(db:DB,orderId:string) {
  const row=db.prepare(`SELECT d.body,d.revision,d.id,p.owner FROM payment_orders p
    JOIN documents d ON d.id=p.document_id AND d.owner=p.owner
    WHERE p.id=? AND p.is_test=0 AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED') AND d.is_test=0 AND d.billing_state='paid'`)
    .bind(orderId).first<{body:string;owner:string;revision:number;id:string}>();
  if(!row)return;
  // Orders started before the upgrade have no saved checkout contact. The only
  // fallback for them is their own account, never the address from a bank reply.
  db.prepare(`INSERT OR IGNORE INTO checkout_emails(order_id,account_id,email)
    SELECT ?,id,email FROM accounts WHERE id=? AND status='active'`).bind(orderId,row.owner).run();
  const now=Date.now();
  const copy=db.prepare('SELECT document_id,revision,sha256,attachment FROM checkout_documents WHERE order_id=?')
    .bind(orderId).first<{document_id:string;revision:number;sha256:string;attachment:Uint8Array|null}>();
  const current=render(row.body);
  // Only pre-migration reservations use the current document. If an old link
  // settles after an edit, its original file is the only one we may deliver.
  let bytes=current;
  if(copy){
    bytes=copy.document_id===row.id && copy.attachment && checksum(copy.attachment)===copy.sha256 ? copy.attachment : null;
    const matched=row.revision===copy.revision && current && checksum(current)===copy.sha256;
    db.prepare('UPDATE checkout_documents SET verification=?,attachment=NULL WHERE order_id=?')
      .bind(!bytes?'invalid':matched?'matched':'changed',orderId).run();
  }
  db.prepare(`INSERT INTO contract_mail(order_id,state,attachment,next_at,created_at,updated_at,last_error)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(order_id) DO NOTHING`)
    .bind(orderId,bytes?'pending':'failed',bytes,now,now,now,bytes?null:'DOCUMENT_INVALID').run();
}

export function cancelPaidWord(db:DB,orderId:string) {
  db.prepare(`UPDATE contract_mail SET state='cancelled',attachment=NULL,updated_at=?
    WHERE order_id=? AND state IN ('pending','sending')`).bind(Date.now(),orderId).run();
}

// A paused refund is reversible. Keep the original file and its retry key
// while allowing unrelated orders to advance in the same queue.
const notPaused=`${deliveryAllowed('contract_mail.order_id')} AND NOT EXISTS(SELECT 1 FROM payment_orders p WHERE p.id=contract_mail.order_id AND ${pausedSql()})`;
function claim(db:DB,now:number):Job|'skip'|null {
  return db.writeTransaction(()=>{
    const next=db.prepare(`SELECT order_id,attempts,generation,coalesce(window_start,created_at) AS created_at FROM contract_mail
      WHERE state IN ('pending','sending') AND next_at<=? AND ${notPaused} ORDER BY next_at,order_id LIMIT 1`)
      .bind(now).first<{order_id:string,attempts:number,generation:number,created_at:number}>();
    if(!next)return null;
    const id=next.order_id;
    // A refund hold may last longer than the retry window. No provider
    // deduplication deadline exists before the very first attempt.
    if((next.attempts>0&&next.created_at<=now-maxAge) || next.attempts>retryDelays.length) {
      db.prepare(`UPDATE contract_mail SET state='failed',updated_at=?,last_error=CASE WHEN state='sending' OR last_error='MAIL_OUTCOME_UNKNOWN' THEN 'MAIL_OUTCOME_UNKNOWN' ELSE 'RETRY_LIMIT' END
        WHERE order_id=?`).bind(now,id).run();
      return 'skip' as const;
    }
    const job=db.prepare(`SELECT c.email,m.attachment AS file,s.sha256
      FROM contract_mail m JOIN checkout_emails c ON c.order_id=m.order_id
      JOIN payment_orders p ON p.id=m.order_id
      JOIN documents d ON d.id=p.document_id AND d.owner=p.owner
      LEFT JOIN checkout_documents s ON s.order_id=m.order_id
      JOIN accounts a ON a.id=c.account_id AND a.email=c.email AND a.status='active'
      WHERE m.order_id=? AND m.attachment IS NOT NULL AND p.is_test=0 AND d.is_test=0
        AND ${serviceAccessSql('contract')} AND d.billing_state='paid'
        AND (p.owner=c.account_id OR p.owner LIKE 'guest:%')`)
      .bind(id).first<{email:string,file:Uint8Array;sha256:string|null}>();
    if(!job){cancelPaidWord(db,id);return 'skip' as const}
    if(job.sha256&&checksum(job.file)!==job.sha256){
      db.prepare("UPDATE contract_mail SET state='failed',last_error='DOCUMENT_INVALID',updated_at=? WHERE order_id=?").bind(now,id).run();
      return 'skip' as const;
    }
    const started=next.attempts===0?now:next.created_at;
    db.prepare(`UPDATE contract_mail SET state='sending',attempts=attempts+1,next_at=?,updated_at=?,window_start=?,
        last_error=CASE WHEN state='sending' THEN 'MAIL_OUTCOME_UNKNOWN' ELSE last_error END
        WHERE order_id=?`).bind(now+leaseMs,now,started,id).run();
    return {...job,generation:next.generation,orderId:id,attempt:next.attempts+1,createdAt:started};
  });
}

async function deliver(db:DB,job:Job,config:MailConfig) {
  const mailType='contract';
  const started=performance.now();
  diagnostic('mail.send_started',{mailType});
  let providerId:string;
  try {
    providerId=await sendMail(config,job.email,{
      subject:'Ваш договор в Word — Criterion',
      text:'Оплата подтверждена. Во вложении готовый договор в формате Word без печати и подписи.\n\nЧтобы открыть его в личном кабинете, войдите с этим адресом электронной почты.\n'+new URL('/auth',config.AUTH_PUBLIC_URL).href+'\n\nCriterion',
      attachments:[{filename:'criterion.docx',content:Buffer.from(job.file).toString('base64')}],
    },'criterion-word-'+job.orderId+keySuffix(job.generation));
  } catch(error) {
    const rejected=error instanceof AppError && error.code==='MAIL_PROVIDER_REJECTED';
    const upstreamStatus=error instanceof AppError?error.upstreamStatus:undefined;
    const code=rejected?'MAIL_PROVIDER_REJECTED':'MAIL_OUTCOME_UNKNOWN';
    const now=Date.now(),delay=retryDelays[job.attempt-1];
    const retry=(!rejected||upstreamStatus===429) && delay!==undefined && now+delay<job.createdAt+maxAge;
    db.prepare(`UPDATE contract_mail SET state=?,
      last_error=CASE WHEN last_error='MAIL_OUTCOME_UNKNOWN' THEN last_error ELSE ? END,updated_at=?,next_at=? WHERE order_id=? AND state='sending' AND attempts=? AND generation=?`)
      .bind(retry?'pending':'failed',code,now,now+(delay??0),job.orderId,job.attempt,job.generation).run();
    diagnostic(rejected?'mail.provider_rejected':'mail.outcome_unknown',{
      mailType,status:rejected?'PROVIDER_REJECTED':'OUTCOME_UNKNOWN',errorCode:code,upstreamStatus,
      durationMs:Math.round(performance.now()-started)
    },'error');
    return;
  }
  // An old worker must never overwrite a newer claim or undo a refund.
  // A refund cannot recall an in-flight message. Keep the provider's receipt
  // even when a refund already cancelled all further attempts.
  db.prepare(`UPDATE contract_mail SET state=CASE WHEN state='cancelled' THEN state ELSE 'accepted' END,
    provider_id=?,attachment=NULL,last_error=NULL,updated_at=?
    WHERE order_id=? AND state IN ('sending','cancelled') AND attempts=? AND generation=?`).bind(providerId,Date.now(),job.orderId,job.attempt,job.generation).run();
  diagnostic('mail.provider_accepted',{mailType,status:'PROVIDER_ACCEPTED',providerMessageId:providerId,
    durationMs:Math.round(performance.now()-started)});
}

async function flush() {
  const config=process.env as MailConfig;
  const db=getDatabase();
  if(!mailReady(config)){
    // A failed job is visible to support. Keep the approved file for recovery.
    const now=Date.now();
    if(db.prepare(`SELECT 1 FROM contract_mail WHERE state IN ('pending','sending') AND created_at<=? AND ${notPaused} LIMIT 1`).bind(now-maxAge).first()){
      db.prepare(`UPDATE contract_mail SET state='failed',last_error=CASE WHEN state='sending' OR last_error='MAIL_OUTCOME_UNKNOWN' THEN 'MAIL_OUTCOME_UNKNOWN' ELSE 'MAIL_CONFIG_INVALID' END,updated_at=?
        WHERE state IN ('pending','sending') AND created_at<=? AND ${notPaused}`).bind(now,now-maxAge).run();
      diagnostic('mail.send_skipped',{mailType:'contract',status:'CONFIG_INVALID',errorCode:'MAIL_CONFIG_INVALID'},'warn');
    }
    return;
  }
  if(!db.prepare(`SELECT 1 FROM contract_mail WHERE state IN ('pending','sending') AND next_at<=? AND ${notPaused} LIMIT 1`).bind(Date.now()).first())return;
  for(let n=0;n<10;n++){
    const job=claim(db,Date.now());
    if(!job)break;
    if(job==='skip')continue;
    await deliver(db,job,config);
  }
}

// A notification does not wait on the provider. A periodic sweep handles
// crashes between commit and send, abandoned leases and delayed retries.
let busy=false;
export function kickContractMail(){
  if(busy)return;
  busy=true;
  void flush().catch(()=>{
    diagnostic('mail.outcome_unknown',{mailType:'contract',status:'OUTCOME_UNKNOWN',errorCode:'MAIL_OUTCOME_UNKNOWN'},'error');
  }).finally(()=>{busy=false});
}
export function startContractMail(){
  if(!process.env.DATABASE_PATH && process.env.NODE_ENV==='production')return;
  const timer=setInterval(kickContractMail,15_000);
  timer.unref();
  kickContractMail();
}
