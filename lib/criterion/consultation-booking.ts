import {env} from '../runtime';
import {HttpError} from './app-error';
import {activeReviewer} from './admin-access';
import {chatEvent} from './chat-events';
import {reviewAccess} from './order-review';
import type {BookingMethod} from './packages';
import {getServiceOrder,presentOrder} from './service-orders';
import {bookable,conflicts,duration,gap} from './schedule-rules';
import {occupied,requireCalendar,schedule} from './schedule-store';

type Choice={slotId:string;zone:string;method:BookingMethod;requestId:string};
type Reservation=Choice & {start:number;eventId:string;status:'pending'|'scheduled'|'completed'};
const unavailable=()=>new HttpError(404,'Запись на консультацию недоступна.');
const conflict=()=>new HttpError(409,'Время уже недоступно. Обновите расписание и выберите другой час.');

function access(id:string,actor:string,write=false){
  requireCalendar();
  const scope=reviewAccess(id,actor);
  if((write&&actor!==scope.owner)||!scope.reviewer_id||!activeReviewer(scope.reviewer_id)
    ||scope.review_state==='waiting')throw unavailable();
  const paid=env.DB.prepare(`SELECT 1 FROM payment_orders p JOIN documents d ON d.id=p.document_id AND d.owner=p.owner
    WHERE p.id=? AND d.billing_state='paid' AND json_extract(p.package_snapshot,'$.id')='consultation'
    AND json_extract(p.package_snapshot,'$.consultationMinutes')=60
    AND (p.consultation_status='pending' OR EXISTS(SELECT 1 FROM consultation_bookings WHERE order_id=p.id))`)
    .bind(id).first();
  if(!paid)throw unavailable();
  return scope.reviewer_id;
}

function reservation(id:string){
  return env.DB.prepare(`SELECT slot_id AS slotId,start_at AS start,event_id AS eventId,method,zone,status,request_id AS requestId
    FROM consultation_bookings WHERE order_id=?`).bind(id).first<Reservation>();
}

export function availability(id:string,actor:string){
  const reviewer=access(id,actor);
  const current=reservation(id);
  if(current){
    const {start,zone,method,status,slotId,requestId}=current;
    return {now:Date.now(),slots:[],booking:{start,zone,method,status,
      ...(status==='pending'&&actor!==reviewer?{slotId,requestId}:{})}};
  }
  const {slots,now}=schedule(reviewer);
  return {now,slots:slots.filter(s=>s.state==='free').map(({id,start})=>({id,start})),booking:null};
}

function reserve(id:string,actor:string,choice:Choice){
  const db=env.DB;
  return db.writeTransaction(()=>{
    const reviewer=access(id,actor,true);
    const previous=reservation(id);
    if(previous){
      if(previous.requestId!==choice.requestId||previous.slotId!==choice.slotId||
        previous.method!==choice.method||previous.zone!==choice.zone)
        throw new HttpError(409,'Для заказа уже выбрано время. Обновите запись.');
      return previous;
    }
    const now=Date.now();
    const slot=db.prepare(`SELECT start_at AS start FROM consultation_slots
      WHERE id=? AND reviewer_id=? AND removed_at IS NULL`).bind(choice.slotId,reviewer).first<{start:number}>();
    if(!slot||!bookable(slot.start,now)||conflicts(slot.start,occupied(slot.start,slot.start)))throw conflict();
    db.prepare(`INSERT INTO consultation_bookings(order_id,slot_id,start_at,zone,method,request_id,event_id,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'pending',?,?)`).bind(id,choice.slotId,slot.start,choice.zone,choice.method,choice.requestId,
      crypto.randomUUID().replaceAll('-',''),now,now).run();
    return reservation(id)!;
  });
}

// No contract, email or meeting URLs go to the simulated calendar. Insert and
// check the same opaque event ID on retries, even if the first reply was lost.
async function ensureMockEvent(eventId:string,start:number){
  const db=env.DB;
  function lookup(){
    return db.prepare('SELECT start_at,end_at FROM calendar_mock_events WHERE id=?')
      .bind(eventId).first<{start_at:number;end_at:number}>();
  }
  try{
    if(!lookup()){
      // A retry can recover a previously created event inside the notice
      // window, but cannot create a new appointment at short notice.
      if(!bookable(start,Date.now()))return 'busy';
      db.prepare(`INSERT INTO calendar_mock_events(id,start_at,end_at)
        SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM calendar_mock_events WHERE start_at<? AND end_at>?)
        ON CONFLICT(id) DO NOTHING`).bind(eventId,start,start+duration,start+duration+gap,start-gap).run();
    }
    const event=lookup();
    if(!event)return 'busy';
    return event.start_at===start&&event.end_at===start+duration?'confirmed':'unknown';
  }catch{return 'unknown';}
}

export async function bookConsultation(id:string,actor:string,choice:Choice){
  const db=env.DB;
  const held=reserve(id,actor,choice);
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
        WHERE id=? AND consultation_status='pending'`).bind(new Date(held.start).toISOString(),held.zone,now,id).run();
      if(!changed.meta.changes)throw conflict();
      db.prepare(`INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,'booked',?)`)
        .bind(crypto.randomUUID(),id,actor.startsWith('guest:')?'guest':actor,now).run();
      chatEvent(id,'booked',now);
      return false;
    });
    if(released)throw conflict();
  }
  return {...availability(id,actor),order:presentOrder(getServiceOrder(id,actor),actor)};
}
