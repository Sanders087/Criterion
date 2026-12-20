import {deliveryAllowed} from './delivery-policy';
import {pausedSql,serviceAccessSql} from './refund-access';
import {getDatabase,isProbeDatabase} from '../../db/sqlite.mjs';
import {calendarEnabled} from './schedule-store';
import {calendarHash,googleMode} from './calendar-client';
import {AppError} from './app-error';
import type {MailConfig} from './mail';
import {recipientForOrder} from './review-approval';
import {sendNotice,simulateNotice,retryDelays,type Notice} from './consultation-notices';

type Job=Notice & {attempt:number;created:number};
type DB=ReturnType<typeof getDatabase>;
const maxAge=23*3_600_000;

// Called in the same transaction as the change and chat message. Do not retry
// an obsolete time after a second move or cancellation.
export function recordNotice(id:string,request:string,notify:boolean,now:number){
  const db=getDatabase();
  db.prepare(`UPDATE consultation_notifications SET state='cancelled',updated_at=?
    WHERE order_id=? AND state IN ('pending','sending')`).bind(now,id).run();
  if(notify)db.prepare(`INSERT INTO consultation_notifications(order_id,request_id,state,next_at,updated_at)
    SELECT id,?,'pending',?,? FROM payment_orders WHERE id=? AND is_test=0`).bind(request,now,now,id).run();
}

function claim(db:DB,now:number,hash:string|null):Job|'skip'|null{
  return db.writeTransaction(()=>{
    // A simulator receipt cannot become a real email after a mode change, or
    // vice versa. Wait for calendar reconciliation before sending a new time.
    const row=db.prepare(`SELECT n.order_id AS orderId,n.request_id AS requestId,n.attempts,h.created_at AS created,
        h.previous_start AS previous,h.next_start AS next,h.zone,b.start_at AS current,
        (${serviceAccessSql('consultation')} AND p.is_test=0 AND p.consultation_status='scheduled'
          AND EXISTS(SELECT 1 FROM documents d WHERE d.id=p.document_id AND d.owner=p.owner AND d.billing_state='paid' AND d.is_test=0)) AS allowed
      FROM consultation_notifications n JOIN consultation_changes h USING(order_id,request_id)
      JOIN payment_orders p ON p.id=n.order_id
      LEFT JOIN consultation_bookings b ON b.order_id=n.order_id AND b.request_id=h.booking_request
        AND b.released_at IS NULL AND b.status='scheduled'
      LEFT JOIN calendar_jobs j ON j.order_id=b.order_id AND j.event_id=b.event_id
      WHERE n.state IN ('pending','sending') AND n.next_at<=? AND NOT ${pausedSql()} AND ${deliveryAllowed('p.id')}
        AND (b.event_id IS NULL OR (? IS NULL AND j.event_id IS NULL)
          OR (j.calendar_hash=? AND j.state='synced' AND j.start_at=b.start_at))
      ORDER BY n.next_at,n.order_id LIMIT 1`).bind(now,hash,hash)
      .first<Omit<Notice,'email'>&{attempts:number;created:number;current:number|null;allowed:number}>();
    if(!row)return null;
    const {orderId,requestId,attempts,previous,next,zone,created}=row;
    let email:string|undefined;
    if(next===row.current && row.allowed){
      try{email=recipientForOrder(orderId);}catch{ /* no longer eligible */ }
    }
    if(!email||next<=now||attempts>retryDelays.length||created+maxAge<=now){
      db.prepare('UPDATE consultation_notifications SET state=?,updated_at=? WHERE order_id=? AND request_id=?')
        .bind(!email||next<=now?'cancelled':'failed',now,orderId,requestId).run();
      return 'skip' as const;
    }
    db.prepare(`UPDATE consultation_notifications SET state='sending',attempts=attempts+1,next_at=?,updated_at=?
      WHERE order_id=? AND request_id=?`).bind(now+60_000,now,orderId,requestId).run();
    return {orderId,requestId,previous,next,zone,email,attempt:attempts+1,created};
  });
}

async function flush(){
  const db=getDatabase();
  for(let n=0;n<10;n++){
    if(!db.prepare("SELECT 1 FROM consultation_notifications WHERE state IN ('pending','sending') AND next_at<=? LIMIT 1")
      .bind(Date.now()).first())return;
    const hash=calendarHash();
    if(googleMode()&&!hash)return;
    const job=claim(db,Date.now(),hash);
    if(!job)return;
    if(job==='skip')continue;
    const {orderId,requestId,attempt}=job;
    try{
      const provider=hash?await sendNotice(job,process.env as MailConfig):await simulateNotice(job);
      db.prepare(`UPDATE consultation_notifications SET state='accepted',provider_id=?,updated_at=?
        WHERE order_id=? AND request_id=? AND state='sending' AND attempts=?`)
        .bind(provider,Date.now(),orderId,requestId,attempt).run();
    }catch(error){
      const now=Date.now(),delay=retryDelays[attempt-1];
      const rejected=error instanceof AppError&&error.code==='MAIL_PROVIDER_REJECTED'&&error.upstreamStatus!==429;
      const retry=!rejected&&delay!==undefined&&now+delay<Math.min(job.next,job.created+maxAge);
      db.prepare(`UPDATE consultation_notifications SET state=?,next_at=?,updated_at=?
        WHERE order_id=? AND request_id=? AND state='sending' AND attempts=?`)
        .bind(retry?'pending':'failed',now+(delay??0),now,orderId,requestId,attempt).run();
    }
  }
}

let busy=false;
export function kickConsultationMail(){
  if(!calendarEnabled()||isProbeDatabase()||busy)return;
  busy=true;
  // A database error must not undo the appointment. The lease expires and
  // the periodic worker can claim the same idempotency key after a restart.
  void flush().catch(()=>{}).finally(()=>{busy=false;});
}
let timer:ReturnType<typeof setInterval>|undefined;
export function startConsultationMail(){
  if(timer||!calendarEnabled()||isProbeDatabase()||(!process.env.DATABASE_PATH&&process.env.NODE_ENV==='production'))return;
  timer=setInterval(kickConsultationMail,15_000);
  timer.unref();
  kickConsultationMail();
}
