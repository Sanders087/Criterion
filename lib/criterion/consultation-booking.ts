import {activeJob,queueChange,queueCreation,reconcileBooking,unavailable as calendarUnavailable} from './calendar-jobs';
import {googleHours,googleMode,calendarHash} from './calendar-client';
import {kickConsultationMail} from './consultation-mail';
import {persistChange} from './consultation-change';
import {serviceAccessSql} from './refund-access';
import {env} from '../runtime';
import {HttpError} from './app-error';
import {activeReviewer} from './admin-access';
import {chatEvent} from './chat-events';
import {reviewAccess} from './order-review';
import type {BookingMethod} from './packages';
import {getServiceOrder,presentOrder} from './service-orders';
import {appointmentRights,bookable,conflicts,duration,gap} from './schedule-rules';
import {occupied,requireCalendar,schedule} from './schedule-store';

type Choice={version?:number;slotId:string;zone:string;method:BookingMethod;requestId:string};
type Reservation=Omit<Choice,'version'> & {start:number;eventId:string;status:'pending'|'scheduled'|'completed'};
const unavailable=()=>new HttpError(404,'Запись на консультацию недоступна.');
const conflict=()=>new HttpError(409,'Время уже недоступно. Обновите расписание и выберите другой час.');

function access(id:string,actor:string,write=false){
  requireCalendar();
  const scope=reviewAccess(id,actor,true);
  if(!scope.access.consultation||(write&&actor!==scope.owner)||!scope.reviewer_id||!activeReviewer(scope.reviewer_id)
    ||scope.review_state==='waiting')throw unavailable();
  const paid=env.DB.prepare(`SELECT p.fulfillment_revision AS version,p.consultation_status AS status,
      (SELECT count(*) FROM consultation_changes h WHERE h.order_id=p.id AND h.action='no_show') AS missed
    FROM payment_orders p JOIN documents d ON d.id=p.document_id AND d.owner=p.owner
    WHERE p.id=? AND ${serviceAccessSql('consultation')} AND d.billing_state='paid' AND (?=0 OR p.is_test=0) AND json_extract(p.package_snapshot,'$.id')='consultation'
    AND json_extract(p.package_snapshot,'$.consultationMinutes')=60
    AND (p.consultation_status IN ('pending','cancelled') OR EXISTS(SELECT 1 FROM consultation_bookings WHERE order_id=p.id))`)
    .bind(id,Number(googleMode())).first<{version:number;status:string;missed:number}>();
  if(!paid)throw unavailable();
  return {...paid,reviewer:scope.reviewer_id};
}

function reservation(id:string){
  return env.DB.prepare(`SELECT slot_id AS slotId,start_at AS start,event_id AS eventId,method,zone,status,request_id AS requestId
    FROM consultation_bookings WHERE order_id=? AND released_at IS NULL`).bind(id).first<Reservation>();
}

export function availability(id:string,actor:string,hours:Awaited<ReturnType<typeof googleHours>>=null){
  const {reviewer,version,status,missed}=access(id,actor);
  const current=reservation(id);
  const now=Date.now();
  const rights=appointmentRights(status,current?.start??0,now,reviewer===actor,missed);
  const notification=reviewer===actor&&current?env.DB.prepare(`SELECT n.state FROM consultation_notifications n
    JOIN consultation_changes h USING(order_id,request_id)
    WHERE n.order_id=? AND h.booking_request=? ORDER BY h.version DESC LIMIT 1`)
    .bind(id,current.requestId).first<{state:string}>()?.state:undefined;
  const job=activeJob(id);
  const mismatch=current&&((googleMode()&&!job)||(job&&job.calendar_hash!==calendarHash()));
  const checking=mismatch||(job&&job.state!=='synced');
  if(checking)rights.canCancel=rights.canMarkNoShow=rights.canReschedule=false;
  const slots=!checking&&(!current||rights.canReschedule)?schedule(reviewer,id,current?.eventId).slots
    .filter(s=>s.state==='free'&&(!googleMode()||(hours&&!conflicts(s.start,hours)))).map(({id,start})=>({id,start})):[];
  // Attendance belongs to the order. The calendar entry stays scheduled
  // until a replacement is confirmed, retaining its original event id.
  const booking=current?{start:current.start,zone:current.zone,method:current.method,
    status:status==='no_show'||status==='manual_review'?status:current.status,
    ...(current.status==='pending'&&actor!==reviewer?{slotId:current.slotId,requestId:current.requestId}:{})}:null;
  const sync=mismatch?'conflict':job?.state??'idle';
  const meetingUrl=job?.meet==='ready'&&sync==='synced'&&status==='scheduled'&&current?.method==='meet'?
    env.DB.prepare('SELECT meeting_url FROM payment_orders WHERE id=?').bind(id).first<{meeting_url:string}>()?.meeting_url:null;
  const google=googleMode()||job?{sync,meet:job?.meet??'none',unavailable:!hours||!!mismatch,...(meetingUrl?{meetingUrl}:{})}:undefined;
  return {now,slots,booking,version,...rights,cancelled:status==='cancelled'&&!current,notification,google};
}

export async function visibleAvailability(id:string,actor:string){
  access(id,actor);
  const hours=googleMode()?await googleHours():null;
  // Recheck identity and paid rights after the provider round trip.
  return availability(id,actor,hours);
}

async function bookingResult(id:string,actor:string){
  const current=await visibleAvailability(id,actor);
  return {...current,order:presentOrder(getServiceOrder(id,actor,true),actor)};
}

function reserve(id:string,actor:string,choice:Choice){
  const db=env.DB;
  return db.writeTransaction(()=>{
    const {reviewer,version,status}=access(id,actor,true);
    const previous=reservation(id);
    if(previous){
      if(previous.requestId!==choice.requestId||previous.slotId!==choice.slotId||
        previous.method!==choice.method||previous.zone!==choice.zone)
        throw new HttpError(409,'Для заказа уже выбрано время. Обновите запись.');
      return previous;
    }
    if((status==='cancelled'||choice.version!==undefined)&&choice.version!==version)
      throw new HttpError(409,'Встреча уже изменилась. Обновите расписание.');
    if(db.prepare('SELECT 1 FROM consultation_changes WHERE order_id=? AND booking_request=?')
      .bind(id,choice.requestId).first())throw conflict();
    const now=Date.now();
    const slot=db.prepare(`SELECT start_at AS start FROM consultation_slots
      WHERE id=? AND reviewer_id=? AND removed_at IS NULL`).bind(choice.slotId,reviewer).first<{start:number}>();
    if(!slot||!bookable(slot.start,now)||conflicts(slot.start,occupied(slot.start,slot.start)))throw conflict();
    db.prepare(`INSERT INTO consultation_bookings(order_id,slot_id,start_at,zone,method,request_id,event_id,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'pending',?,?)`).bind(id,choice.slotId,slot.start,choice.zone,choice.method,choice.requestId,
      crypto.randomUUID().replaceAll('-',''),now,now).run();
    const held=reservation(id)!;
    if(googleMode())queueCreation(id,held.eventId,held.start,choice.requestId,version,actor,choice.method==='meet');
    return held;
  });
}

// No contract, email or meeting URLs go to the simulated calendar. Insert and
// check the same opaque event ID on retries, even if the first reply was lost.
async function ensureMockEvent(eventId:string,start:number){
  const db=env.DB;
  function lookup(){
    return db.prepare('SELECT start_at,end_at FROM calendar_mock_events WHERE cancelled_at IS NULL AND id=?')
      .bind(eventId).first<{start_at:number;end_at:number}>();
  }
  try{
    if(!lookup()){
      // A retry can recover a previously created event inside the notice
      // window, but cannot create a new appointment at short notice.
      if(!bookable(start,Date.now()))return 'busy';
      db.prepare(`INSERT INTO calendar_mock_events(id,start_at,end_at)
        SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM calendar_mock_events WHERE cancelled_at IS NULL AND start_at<? AND end_at>?)
        AND EXISTS(SELECT 1 FROM consultation_bookings b JOIN payment_orders p ON p.id=b.order_id
          WHERE b.released_at IS NULL AND b.event_id=? AND b.start_at=? AND b.status='pending' AND ${serviceAccessSql('consultation')})
        ON CONFLICT(id) DO NOTHING`).bind(eventId,start,start+duration,start+duration+gap,start-gap,eventId,start).run();
    }
    const event=lookup();
    if(!event)return 'busy';
    return event.start_at===start&&event.end_at===start+duration?'confirmed':'unknown';
  }catch{return 'unknown';}
}

export async function bookConsultation(id:string,actor:string,choice:Choice){
  const db=env.DB;
  const held=reserve(id,actor,choice);
  if(googleMode()||activeJob(id)){
    const job=activeJob(id);
    if(!job||job.calendar_hash!==calendarHash())throw calendarUnavailable();
    if(held.status==='pending'&&await reconcileBooking(id)==='busy')throw conflict();
    return bookingResult(id,actor);
  }
  if(held.status==='pending'){
    // A provider operation never holds the SQLite writer lock.
    const outcome=await ensureMockEvent(held.eventId,held.start);
    const released=db.writeTransaction(()=>{
      access(id,actor,true);
      const current=reservation(id);
      if(!current||current.eventId!==held.eventId)throw conflict();
      if(current.status!=='pending')return false;
      const now=Date.now();
      if(outcome==='busy'&&!db.prepare('SELECT 1 FROM calendar_mock_events WHERE id=?').bind(held.eventId).first()){
        db.prepare("DELETE FROM consultation_bookings WHERE order_id=? AND status='pending'").bind(id).run();
        return true;
      }
      if(outcome!=='confirmed'||conflicts(held.start,occupied(held.start,held.start,id,held.eventId))){
        if(!db.prepare("SELECT 1 FROM order_messages WHERE order_id=? AND kind='booking_pending'").bind(id).first()){
          db.prepare('UPDATE payment_orders SET fulfillment_revision=fulfillment_revision+1,updated_at=? WHERE id=?')
            .bind(now,id).run();
          chatEvent(id,'booking_pending',now);
        }
        return false;
      }
      db.prepare("UPDATE consultation_bookings SET status='scheduled',updated_at=? WHERE order_id=?").bind(now,id).run();
      const changed=db.prepare(`UPDATE payment_orders SET consultation_at=?,consultation_timezone=?,meeting_url=NULL,
        consultation_status='scheduled',fulfillment_revision=fulfillment_revision+1,updated_at=?
        WHERE id=? AND consultation_status IN ('pending','cancelled')`).bind(new Date(held.start).toISOString(),held.zone,now,id).run();
      if(!changed.meta.changes)throw conflict();
      db.prepare(`INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,'booked',?)`)
        .bind(crypto.randomUUID(),id,actor.startsWith('guest:')?'guest':actor,now).run();
      chatEvent(id,'booked',now);
      return false;
    });
    if(released)throw conflict();
  }
  return bookingResult(id,actor);
}

type Change={version:number;requestId:string}&({action:'reschedule';slotId:string}|{action:'cancel'|'no_show'});
const stale=()=>new HttpError(409,'Запись изменилась. Обновите расписание и проверьте время встречи.');

// This operation only mutates the local calendar table. Never call a remote
// provider here. Failure rolls back the slot, the event, chat and mail together.
function changeLocalEvent(current:Reservation,next:number|null){
  const db=env.DB;
  try{
    const result=next===null?
      db.prepare('DELETE FROM calendar_mock_events WHERE cancelled_at IS NULL AND id=? AND start_at=? AND end_at=?')
        .bind(current.eventId,current.start,current.start+duration).run():
      db.prepare('UPDATE calendar_mock_events SET start_at=?,end_at=? WHERE cancelled_at IS NULL AND id=? AND start_at=? AND end_at=?')
        .bind(next,next+duration,current.eventId,current.start,current.start+duration).run();
    const event=db.prepare('SELECT start_at,end_at FROM calendar_mock_events WHERE id=?').bind(current.eventId)
      .first<{start_at:number;end_at:number}>();
    if(!result.meta.changes||(next===null?!!event:event?.start_at!==next||event.end_at!==next+duration))throw stale();
  }catch{
    throw new HttpError(503,'Календарь не подтвердил изменение. Прежняя запись сохранена.');
  }
}

export async function syncConsultation(id:string,actor:string,version:number){
  const scope=access(id,actor);
  if(scope.reviewer!==actor||!googleMode())throw unavailable();
  if(scope.version!==version)throw stale();
  await reconcileBooking(id,true);
  return bookingResult(id,actor);
}

export async function changeConsultation(id:string,actor:string,input:Change){
  const db=env.DB;
  const {requestId,action,version}=input;
  const slotId=action==='reschedule'?input.slotId:null;
  const queued=db.writeTransaction(()=>{
    const scope=access(id,actor);
    const reviewer=actor===scope.reviewer;
    const side=reviewer?'reviewer':'customer';
    const past=db.prepare(`SELECT version,actor,action,slot_id FROM consultation_changes
      WHERE order_id=? AND request_id=?`).bind(id,requestId)
      .first<{version:number;actor:string;action:string;slot_id:string|null}>();
    if(past){
      if(past.version!==version||past.actor!==side||past.action!==action||past.slot_id!==slotId)throw stale();
      return;
    }
    const current=reservation(id);
    const job=activeJob(id);
    if(job&&job.action!=='check'){
      if(job.request_id===requestId&&job.actor===actor&&job.version===version&&job.target_slot===slotId&&
         (job.action==='move'?action==='reschedule':job.action==='cancel'&&action==='cancel'))return true;
      throw stale();
    }
    if(googleMode()&&!job||job&&(job.state!=='synced'||job.calendar_hash!==calendarHash()))throw calendarUnavailable();
    if(scope.version!==version||current?.status!=='scheduled')throw stale();
    const now=Date.now();
    const rights=appointmentRights(scope.status,current.start,now,reviewer,scope.missed);
    if(action==='no_show'){
      if(!reviewer)throw new HttpError(403,'Только Андрей может отметить неявку.');
      if(scope.status!=='scheduled')throw stale();
      if(!rights.canMarkNoShow)throw new HttpError(409,'Неявку можно отметить через 15 минут после начала встречи.');
    }else{
      if(action==='cancel'&&reviewer)throw new HttpError(403,'Отменить запись может только клиент.');
      if(scope.status==='manual_review'&&!reviewer)
        throw new HttpError(409,'Обсудите дальнейшие действия с Андреем в чате.');
      if(action==='cancel'?!rights.canCancel:!rights.canReschedule)
        throw new HttpError(409,'Изменить встречу самостоятельно можно за 24 часа до начала. Напишите Андрею в чат.');
    }
    let next:number|null=null;
    if(slotId){
      const slot=db.prepare(`SELECT start_at AS start FROM consultation_slots
        WHERE id=? AND reviewer_id=? AND removed_at IS NULL`).bind(slotId,scope.reviewer).first<{start:number}>();
      if(!slot||slot.start===current.start||!bookable(slot.start,now)
          ||conflicts(slot.start,occupied(slot.start,slot.start,id,current.eventId)))throw conflict();
      next=slot.start;
    }
    if(action!=='no_show'){
      if(job){
        queueChange(job,requestId,version,actor,slotId,next);
        return true;
      }
      changeLocalEvent(current,next);
      if(next===null)db.prepare('DELETE FROM consultation_bookings WHERE order_id=?').bind(id).run();
      else db.prepare('UPDATE consultation_bookings SET slot_id=?,start_at=?,updated_at=? WHERE order_id=?')
        .bind(slotId,next,now,id).run();
    }
    persistChange(id,actor,requestId,version,side,action,slotId,current,next,now,scope);
  });
  if(queued&&await reconcileBooking(id)==='busy')throw conflict();
  kickConsultationMail();
  return bookingResult(id,actor);
}
