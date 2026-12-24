import {createHash} from 'node:crypto';
import {env} from '../runtime';
import {isProbeDatabase} from '../../db/sqlite.mjs';
import {activeReviewer,configuredReviewer} from './admin-access';
import {HttpError} from './app-error';
import {calendarClient,calendarHash,googleMode} from './calendar-client';
import {chatEvent} from './chat-events';
import {persistChange} from './consultation-change';
import {kickConsultationMail} from './consultation-mail';
import {serviceAccessSql} from './refund-access';
import {syncGoogleEvent,type CalendarTask,type CalendarResult} from './google-sync';
import {recoverCalendarProbe} from './google-probe';
import {duration,minute} from './schedule-rules';

type Job={
  event_id:string;order_id:string;action:CalendarTask['action'];state:'pending'|'synced'|'conflict';
  start_at:number;target_at:number|null;target_slot:string|null;calendar_hash:string;
  request_id:string;actor:string;version:number;meet_request:string|null;
  meet:'pending'|'failed'|'ready'|'none';sent:number;attempts:number;next_at:number;lease:string|null;lease_until:number|null;
};
type Booking={
  start:number;requestId:string;zone:string;reviewer:string;status:string;version:number;
  meetingUrl:string|null;allowed:number;
};
const opaque=()=>crypto.randomUUID().replaceAll('-','');
const stale=()=>new HttpError(409,'Запись изменилась. Обновите расписание.');
export const unavailable=()=>new HttpError(503,'Календарь временно недоступен. Попробуйте позже.');

export function activeJob(id:string){
  return env.DB.prepare("SELECT * FROM calendar_jobs WHERE order_id=? AND state<>'closed'").bind(id).first<Job>();
}

// Persist intent in the same transaction as the local hold.
export function queueCreation(id:string,event:string,start:number,request:string,version:number,actor:string,meet:boolean){
  const hash=calendarHash();
  if(!hash)throw unavailable();
  const now=Date.now();
  env.DB.prepare(`INSERT INTO calendar_jobs(event_id,order_id,calendar_hash,action,state,start_at,request_id,
    version,actor,meet_request,meet,next_at,updated_at) VALUES(?,?,?,'create','pending',?,?,?,?,?,?,?,?)`)
    .bind(event,id,hash,start,request,version,actor,meet?opaque():null,meet?'pending':'none',now,now).run();
}

export function queueChange(job:Job,request:string,version:number,actor:string,slot:string|null,target:number|null){
  if(!googleMode()||job.calendar_hash!==calendarHash())throw unavailable();
  if(job.state!=='synced'||job.action!=='check')throw stale();
  // A read-only audit can lose its lease to this change. Its eventual result is discarded.
  const now=Date.now();
  env.DB.prepare(`UPDATE calendar_jobs SET action=?,state='pending',target_at=?,target_slot=?,request_id=?,
    actor=?,version=?,attempts=0,sent=0,next_at=?,updated_at=?,lease=NULL,lease_until=NULL WHERE event_id=?`)
    .bind(target===null?'cancel':'move',target,slot,request,actor,version,now,now,job.event_id).run();
}

function eligible(job:Job){
  if(job.calendar_hash!==calendarHash())return null;
  const row=env.DB.prepare(`SELECT b.start_at AS start,b.zone,b.request_id AS requestId,p.meeting_url AS meetingUrl,
      p.consultation_status AS status,p.fulfillment_revision AS version,r.reviewer_id AS reviewer,
      (${serviceAccessSql('consultation')} AND b.released_at IS NULL AND b.status<>'completed') AS allowed
    FROM consultation_bookings b JOIN payment_orders p ON p.id=b.order_id JOIN order_reviews r ON r.order_id=p.id
    WHERE b.order_id=? AND b.event_id=? AND p.is_test=0`).bind(job.order_id,job.event_id).first<Booking>();
  return row&&(job.action==='refund'||(row.allowed&&row.start===job.start_at&&activeReviewer(row.reviewer)))?row:null;
}

function claim(id:string,manual:boolean){
  const db=env.DB;
  return db.writeTransaction(()=>{
    const job=activeJob(id);
    const now=Date.now();
    if(!job||(job.lease_until??0)>now)return;
    const row=eligible(job);
    if(!row)return;
    if(!manual&&job.attempts>=2&&job.next_at>now)return;
    const lease=crypto.randomUUID();
    // Request a new conference only after an explicit retry of a known failure.
    if(manual&&job.action==='check'&&job.meet==='failed'&&job.state==='synced'){
      job.action='meet';
      job.meet_request=opaque();
      job.state='pending';
      job.meet='pending';
      job.sent=0;
      job.attempts=0;
    }
    db.prepare(`UPDATE calendar_jobs SET action=?,state=?,meet_request=?,meet=?,sent=?,attempts=?,
      lease=?,lease_until=?,next_at=? WHERE event_id=?`).bind(job.action,job.state,job.meet_request,job.meet,
        job.sent,job.attempts,lease,now+minute,now+minute,job.event_id).run();
    return {...job,lease,meetingUrl:row.meetingUrl};
  });
}

function ownsLease(job:Job){
  return env.DB.prepare(`SELECT 1 FROM calendar_jobs WHERE event_id=? AND lease=? AND lease_until>?
    AND action=? AND state<>'closed'`).bind(job.event_id,job.lease,Date.now(),job.action).first();
}

function beforeWrite(job:Job){
  const db=env.DB;
  return db.writeTransaction(()=>{
    if(!ownsLease(job)||!eligible(job))return false;
    db.prepare('UPDATE calendar_jobs SET sent=1 WHERE event_id=?').bind(job.event_id).run();
    return true;
  });
}

function touch(id:string,now:number){
  env.DB.prepare('UPDATE payment_orders SET fulfillment_revision=fulfillment_revision+1,updated_at=? WHERE id=?')
    .bind(now,id).run();
}

function retry(job:Job,now:number,conflict:boolean){
  // A read timeout alone does not invalidate a previously confirmed meeting.
  const state=conflict||job.state==='conflict'?'conflict':
    job.action==='check'&&job.state==='synced'?'synced':'pending';
  const delay=conflict?5*minute:Math.min(15_000*2**Math.min(6,job.attempts),15*minute);
  env.DB.prepare(`UPDATE calendar_jobs SET state=?,attempts=attempts+1,next_at=?,updated_at=?,lease=NULL,lease_until=NULL
    WHERE event_id=?`).bind(state,now+delay,now,job.event_id).run();
  if(state!=='synced'&&job.action!=='refund'&&(!job.attempts||job.state!==state)){
    touch(job.order_id,now);
    chatEvent(job.order_id,'booking_pending',now,undefined,undefined,state==='conflict'?
      'Время встречи требует сверки. Андрей увидит уведомление в заказе.':
      'Проверяем запись в календаре. Дождитесь подтверждения в чате.');
  }
}

function close(job:Job,now:number){
  env.DB.prepare(`UPDATE calendar_jobs SET state='closed',lease=NULL,lease_until=NULL,updated_at=?
    WHERE event_id=?`).bind(now,job.event_id).run();
}

function apply(job:Job,row:Booking,result:CalendarResult,now:number){
  const db=env.DB;
  const id=job.order_id;
  if(result.status==='unknown'||result.status==='conflict'){
    retry(job,now,result.status==='conflict');
    return;
  }
  if(result.status==='busy'){
    // A definitive refusal before any remote write releases only the candidate.
    if(job.action==='create'){
      db.prepare("DELETE FROM consultation_bookings WHERE event_id=? AND status='pending'").bind(job.event_id).run();
      close(job,now);
    }else{
      db.prepare(`UPDATE calendar_jobs SET action='check',state='synced',lease=NULL,lease_until=NULL,
        target_at=NULL,target_slot=NULL,next_at=?,updated_at=? WHERE event_id=?`).bind(now+minute,now,job.event_id).run();
    }
    touch(id,now);
    if(job.attempts)chatEvent(id,'booking_pending',now,undefined,undefined,job.action==='move'?
      'Перенести встречу не удалось. Прежняя запись сохранена.':'Выбранный час занят. Выберите другое время консультации.');
    return;
  }
  if(result.status==='cancelled'&&job.action==='refund'){
    close(job,now);
    return;
  }
  if(job.action==='cancel'||job.action==='move'){
    const move=job.action==='move';
    if(move){
      db.prepare('UPDATE consultation_bookings SET slot_id=?,start_at=?,updated_at=? WHERE event_id=?')
        .bind(job.target_slot,job.target_at,now,job.event_id).run();
    }else{
      db.prepare('DELETE FROM consultation_bookings WHERE event_id=?').bind(job.event_id).run();
    }
    persistChange(id,job.actor,job.request_id,row.version,job.actor===row.reviewer?'reviewer':'customer',
      move?'reschedule':'cancel',job.target_slot,row,job.target_at,now,{status:row.status,missed:0},job.version);
    if(!move){close(job,now);return;}
  }
  if(result.status!=='confirmed')throw stale();
  if(job.action==='create'){
    db.prepare("UPDATE consultation_bookings SET status='scheduled',updated_at=? WHERE event_id=?")
      .bind(now,job.event_id).run();
    db.prepare(`UPDATE payment_orders SET consultation_at=?,consultation_timezone=?,consultation_status='scheduled'
      WHERE id=?`).bind(new Date(row.start).toISOString(),row.zone,id).run();
    db.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)')
      .bind(crypto.randomUUID(),id,job.actor.startsWith('guest:')?'guest':job.actor,'booked',now).run();
    chatEvent(id,'booked',now,undefined,undefined,'Запись на консультацию подтверждена. Время указано в карточке встречи.');
  }
  let {url,meet}=result;
  if(url){
    const digest=createHash('sha256').update(url).digest('hex');
    db.prepare('INSERT INTO calendar_rooms(digest,event_id) VALUES(?,?) ON CONFLICT DO NOTHING')
      .bind(digest,job.event_id).run();
    if(!db.prepare('SELECT 1 FROM calendar_rooms WHERE digest=? AND event_id=?').bind(digest,job.event_id).first()){
      url=null;
      meet='failed';
    }
  }
  if(job.action!=='check'||job.state!=='synced'||meet!==job.meet||row.meetingUrl!==url){
    db.prepare('UPDATE payment_orders SET meeting_url=?,updated_at=? WHERE id=?').bind(url,now,id).run();
    if(job.action!=='move')touch(id,now);
  }
  db.prepare(`UPDATE calendar_jobs SET action='check',state='synced',lease=NULL,lease_until=NULL,meet=?,
    start_at=coalesce(target_at,start_at),target_at=NULL,target_slot=NULL,sent=0,attempts=0,next_at=?,updated_at=?
    WHERE event_id=?`).bind(meet,now+(meet==='pending'?15_000:5*minute),now,job.event_id).run();
  if(meet==='failed'&&job.meet!=='failed')
    chatEvent(id,'booking_pending',now,undefined,undefined,'Время подтверждено. Для получения ссылки Google Meet нужна повторная проверка.');
}

export async function reconcileBooking(id:string,manual=false){
  const api=calendarClient();
  if(!api)return;
  const job=claim(id,manual);
  if(!job)return;
  const result=await syncGoogleEvent(api,{eventId:job.event_id,action:job.action,start:job.start_at,target:job.target_at,
    meetRequest:job.meet_request,sent:!!job.sent,previouslyVerified:url=>{
      if(job.meet!=='ready'||(job.meetingUrl!==null&&job.meetingUrl!==url))return false;
      // A no-show clears the displayed URL. The event-specific binding survives.
      const digest=createHash('sha256').update(url).digest('hex');
      return !!env.DB.prepare('SELECT 1 FROM calendar_rooms WHERE digest=? AND event_id=?')
        .bind(digest,job.event_id).first();
    }},()=>beforeWrite(job));
  const applied=env.DB.writeTransaction(()=>{
    const row=eligible(job);
    if(!row||!ownsLease(job))return false;
    apply(job,row,result,Date.now());
    return true;
  });
  if(applied&&job.action==='move')kickConsultationMail();
  return applied?result.status:undefined;
}

let timer:ReturnType<typeof setInterval>|undefined,running=false;
async function sweep(){
  if(running||isProbeDatabase()||!calendarHash())return;
  running=true;
  try{
    const now=Date.now();
    const reviewer=configuredReviewer();
    const current=activeReviewer(reviewer)?reviewer:null;
    const rows=env.DB.prepare(`SELECT j.order_id FROM calendar_jobs j
      JOIN consultation_bookings b ON b.event_id=j.event_id
      JOIN payment_orders p ON p.id=j.order_id JOIN order_reviews r ON r.order_id=j.order_id
      WHERE j.state<>'closed' AND j.calendar_hash=? AND j.next_at<=? AND coalesce(j.lease_until,0)<=?
      AND (j.action='refund' OR (r.reviewer_id=? AND b.status<>'completed' AND b.released_at IS NULL
        AND (j.action<>'check' OR j.state<>'synced' OR j.start_at+?>?) AND ${serviceAccessSql('consultation')}))
      ORDER BY j.next_at LIMIT 12`).bind(calendarHash(),now,now,current??null,duration,now).all().results as {order_id:string}[];
    for(const {order_id:id} of rows){
      try{await reconcileBooking(id);}catch{ /* The durable lease expires after an interrupted write. */ }
    }
  }finally{running=false;}
}

export function startCalendarSync(){
  if(timer||!calendarHash()||isProbeDatabase()||(!process.env.DATABASE_PATH&&process.env.NODE_ENV==='production'))return;
  const run=()=>void sweep().catch(()=>{});
  timer=setInterval(run,15_000);
  timer.unref();
  // Recover probes independently so cleanup cannot delay a customer's booking.
  const clean=()=>void recoverCalendarProbe().catch(()=>{});
  setInterval(clean,60_000).unref();
  clean();
  run();
}
