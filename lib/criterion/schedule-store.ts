import {googleMode,googleHours} from './calendar-client';
import {env} from '../runtime';
import {activeReviewer} from './admin-access';
import {HttpError} from './app-error';
import {bookable,conflicts,duration,gap,horizon,localCalendar,type Interval} from './schedule-rules';

export function calendarEnabled(){
  return googleMode()||localCalendar(process.env.CRITERION_CALENDAR_MODE,process.env.AUTH_PUBLIC_URL);
}
export function requireCalendar(){
  if(!calendarEnabled())throw new HttpError(404,'Расписание недоступно.');
}

// There is one shared calendar. A change of reviewer must not erase the old
// commitments. Pending reservations and legacy appointments count as busy.
export function occupied(from:number,to:number,exceptOrder='',exceptEvent=''){
  const lower=from-gap,upper=to+duration+gap;
  return env.DB.prepare(`
    SELECT start_at AS start,end_at AS end FROM calendar_mock_events
      WHERE cancelled_at IS NULL AND end_at>? AND start_at<? AND id<>?
    UNION ALL SELECT start_at,start_at+? FROM consultation_bookings
      WHERE released_at IS NULL AND start_at>? AND start_at<? AND order_id<>?
    UNION ALL SELECT target_at,target_at+? FROM calendar_jobs
      WHERE state<>'closed' AND target_at>? AND target_at<? AND order_id<>?
    UNION ALL SELECT start,start+length FROM (
      SELECT unixepoch(p.consultation_at,'subsec')*1000 AS start,
        coalesce(nullif(json_extract(p.package_snapshot,'$.consultationMinutes'),0),60)*60000 AS length
      FROM payment_orders p WHERE p.consultation_status IN ('offered','scheduled','completed')
      AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED') AND p.id<>?
      AND NOT EXISTS(SELECT 1 FROM consultation_bookings b WHERE b.order_id=p.id)
    ) WHERE start+length>? AND start<?`)
    .bind(lower,upper,exceptEvent,duration,lower-duration,upper,exceptOrder,duration,lower-duration,upper,exceptOrder,exceptOrder,lower,upper)
    .all().results as Interval[];
}

export function checkLegacyChange(id:string,proposed?:string){
  const row=env.DB.prepare(`SELECT p.consultation_at,p.consultation_status,r.state,b.slot_id
    FROM payment_orders p LEFT JOIN order_reviews r ON r.order_id=p.id
    LEFT JOIN consultation_bookings b ON b.order_id=p.id WHERE p.id=?`).bind(id)
    .first<{consultation_at:string|null;consultation_status:string;state:string|null;slot_id:string|null}>();
  if(!row||row.slot_id||(calendarEnabled()&&row.state&&['pending','cancelled'].includes(row.consultation_status)))
    throw new HttpError(409,'Используйте расписание консультаций в чате.');
  if(!calendarEnabled())return;
  const start=Date.parse(proposed??row.consultation_at??'');
  if(!Number.isFinite(start)||conflicts(start,occupied(start,start,id)))
    throw new HttpError(409,'Это время уже занято. Выберите другой час.');
}

type Slot={id:string;start:number;status:string|null};
export function schedule(reviewer:string,exceptOrder='',exceptEvent='') {
  requireCalendar();
  if(!activeReviewer(reviewer))throw new HttpError(403,'Управлять расписанием может только назначенный эксперт.');
  const now=Date.now();
  const published=env.DB.prepare(`SELECT s.id,s.start_at AS start,b.status FROM consultation_slots s
    LEFT JOIN consultation_bookings b ON b.slot_id=s.id AND b.released_at IS NULL
    WHERE s.reviewer_id=? AND s.removed_at IS NULL AND s.start_at>? AND s.start_at<=?
    ORDER BY s.start_at`).bind(reviewer,now-duration,now+horizon).all().results as Slot[];
  const busy=published.length?occupied(now-duration,now+horizon,exceptOrder,exceptEvent):[];
  return {now,slots:published.map(({id,start,status})=>({id,start,state:
    status==='pending'?'pending':status?'booked':bookable(start,now)&&!conflicts(start,busy)?'free':'busy'}))};
}

export function changeSchedule(reviewer:string,input:{start:number;requestId:string}|{id:string}){
  const db=env.DB;
  return db.writeTransaction(()=>{
    requireCalendar();
    if(!activeReviewer(reviewer))throw new HttpError(403,'Расписание недоступно.');
    const now=Date.now();
    if('start' in input){
      const previous=db.prepare('SELECT start_at FROM consultation_slots WHERE reviewer_id=? AND request_id=?')
        .bind(reviewer,input.requestId).first<{start_at:number}>();
      if(previous){
        if(previous.start_at!==input.start)throw new HttpError(409,'Запрос уже использован для другого времени.');
      }else{
        if(!bookable(input.start,now))throw new HttpError(400,'Выберите начало встречи в промежутке от 24 часов до 14 дней.');
        const added=db.prepare(`INSERT INTO consultation_slots(id,reviewer_id,start_at,request_id,created_at)
          VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`).bind(crypto.randomUUID(),reviewer,input.start,input.requestId,now).run();
        if(!added.meta.changes)throw new HttpError(409,'Это время уже опубликовано.');
      }
    }else{
      const changed=db.prepare(`UPDATE consultation_slots SET removed_at=? WHERE id=? AND reviewer_id=?
        AND NOT EXISTS(SELECT 1 FROM consultation_bookings WHERE slot_id=? AND released_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM calendar_jobs WHERE target_slot=? AND state<>'closed')`).bind(now,input.id,reviewer,input.id,input.id).run();
      if(!changed.meta.changes)throw new HttpError(409,'Час уже забронирован или недоступен.');
    }
    return schedule(reviewer);
  });
}

export async function visibleSchedule(reviewer:string){
  const initial=schedule(reviewer);
  if(!googleMode())return initial;
  const hours=await googleHours();
  const current=schedule(reviewer);
  const counters=env.DB.prepare(`SELECT count(*) FILTER(WHERE j.state='pending') AS pending,
      count(*) FILTER(WHERE j.state='conflict') AS conflicts,
      count(*) FILTER(WHERE j.meet='failed') AS meetFailed
    FROM calendar_jobs j JOIN order_reviews r ON r.order_id=j.order_id
    WHERE j.state<>'closed' AND r.reviewer_id=?`).bind(reviewer).first();
  return {...current,google:{...counters,unavailable:hours===null},
    slots:current.slots.map(s=>s.state==='free'&&(!hours||conflicts(s.start,hours))?{...s,state:'busy'}:s)};
}
