import {createHash} from 'node:crypto';
import {bangkokDate,recurringStarts,validException,weeklyValid,type BatchItem,type SchedulePlan} from './availability';
import {googleMode,googleHours} from './calendar-client';
import {env} from '../runtime';
import {activeReviewer,adminRoles,configuredReviewer} from './admin-access';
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

type Slot={id:string;start:number;status:string|null;weekly?:boolean;virtual?:boolean};

function requireReviewer(reviewer:string) {
  requireCalendar();
  if(!activeReviewer(reviewer))throw new HttpError(403,'Управлять расписанием может только назначенный эксперт.');
}

function readPlan(reviewer:string,now:number):SchedulePlan {
  const row=env.DB.prepare('SELECT version,weekly,closed_dates FROM consultation_plans WHERE reviewer_id=?')
    .bind(reviewer).first<{version:number;weekly:string;closed_dates:string}>();
  if(!row)return {version:0,weekly:[],closedDates:[]};
  const dates:string[]=JSON.parse(row.closed_dates);
  const today=bangkokDate(now);
  return {version:row.version,weekly:JSON.parse(row.weekly),closedDates:dates.filter(date=>date>=today)};
}

// Stable UUIDs let independent readers see the same weekly hour without a write
// on every calendar poll. Booking always re-derives the offer in its transaction.
function weeklyId(reviewer:string,version:number,start:number) {
  const hex=createHash('sha256').update(JSON.stringify([reviewer,version,start])).digest('hex');
  return [hex.slice(0,8),hex.slice(8,12),'8'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20,32)].join('-');
}

function publication(reviewer:string,plan:SchedulePlan,now:number) {
  const closed=new Set(plan.closedDates),removed=new Set<number>();
  const times=recurringStarts(plan.weekly,now);
  const generated=new Set(times);
  const rows=env.DB.prepare(`SELECT s.id,s.start_at AS start,s.removed_at,
    s.request_id LIKE 'weekly:%' AS recurring,
    coalesce(b.status,CASE WHEN j.event_id IS NOT NULL THEN 'pending' END) AS status
    FROM consultation_slots s
    LEFT JOIN consultation_bookings b ON b.slot_id=s.id AND b.released_at IS NULL
    LEFT JOIN calendar_jobs j ON j.target_slot=s.id AND j.state<>'closed'
    WHERE s.reviewer_id=? AND s.start_at>? AND s.start_at<=?`)
    .bind(reviewer,now-duration,now+horizon).all().results as (Slot&{removed_at:number|null;recurring:number})[];
  const byTime=new Map<number,Slot>();
  for(const {id,start,status,removed_at,recurring} of rows){
    if(removed_at!==null){removed.add(start);continue;}
    // An exception never cancels a booking or a held move. A manually
    // published hour remains stored when its date is temporarily closed.
    if(!status&&(closed.has(bangkokDate(start))||(recurring&&!generated.has(start))))continue;
    byTime.set(start,{id,start,status,...(recurring?{weekly:true}:{})});
  }
  for(const start of times){
    if(byTime.has(start)||removed.has(start)||closed.has(bangkokDate(start)))continue;
    byTime.set(start,{id:weeklyId(reviewer,plan.version,start),start,status:null,weekly:true,virtual:true});
  }
  return {byTime,times};
}

// Called only from an existing write transaction. Foreign keys then protect
// the same slot through reservation, reconciliation, rescheduling and release.
export function resolveSlot(reviewer:string,id:string,now:number) {
  const {byTime}=publication(reviewer,readPlan(reviewer,now),now);
  const row=Array.from(byTime.values()).find(item=>item.id===id);
  if(!row||row.status)return;
  if(row.virtual)insertSlot(reviewer,row.start,'weekly:'+row.id,now,row.id);
  return row;
}

function assemble(reviewer:string,now:number,plan:SchedulePlan,exceptOrder='',exceptEvent='') {
  const {byTime}=publication(reviewer,plan,now);
  const busy=byTime.size?occupied(now-duration,now+horizon,exceptOrder,exceptEvent):[];
  const slots=Array.from(byTime.values()).sort((a,b)=>a.start-b.start)
    .map(({id,start,status,weekly})=>({id,start,...(weekly?{weekly}:{}),state:
      status==='pending'?'pending':status?'booked':bookable(start,now)&&!conflicts(start,busy)?'free':'busy'}));
  return {now,plan,slots};
}
export function schedule(reviewer:string,exceptOrder='',exceptEvent='') {
  requireReviewer(reviewer);
  const now=Date.now();
  return assemble(reviewer,now,readPlan(reviewer,now),exceptOrder,exceptEvent);
}

function insertSlot(reviewer:string,start:number,requestId:string,now:number,id:string=crypto.randomUUID()){
  const added=env.DB.prepare(`INSERT INTO consultation_slots(id,reviewer_id,start_at,request_id,created_at)
    VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`).bind(id,reviewer,start,requestId,now).run();
  if(!added.meta.changes)throw new HttpError(409,'Это время уже опубликовано.');
}

function addManual(reviewer:string,start:number,requestId:string,now:number){
  // A previously booked weekly time may have been cancelled after the rule
  // changed. Replace its dormant row only when no booking or move holds it.
  env.DB.prepare(`UPDATE consultation_slots SET removed_at=? WHERE reviewer_id=? AND start_at=? AND removed_at IS NULL
    AND request_id LIKE 'weekly:%'
    AND NOT EXISTS(SELECT 1 FROM consultation_bookings WHERE slot_id=consultation_slots.id AND released_at IS NULL)
    AND NOT EXISTS(SELECT 1 FROM calendar_jobs WHERE target_slot=consultation_slots.id AND state<>'closed')`)
    .bind(now,reviewer,start).run();
  insertSlot(reviewer,start,requestId,now);
}

export function changeSchedule(reviewer:string,input:{start:number;requestId:string}|{id:string}){
  const db=env.DB;
  return db.writeTransaction(()=>{
    requireReviewer(reviewer);
    const now=Date.now();
    if('start' in input){
      const previous=db.prepare('SELECT start_at FROM consultation_slots WHERE reviewer_id=? AND request_id=?')
        .bind(reviewer,input.requestId).first<{start_at:number}>();
      if(previous){
        if(previous.start_at!==input.start)throw new HttpError(409,'Запрос уже использован для другого времени.');
      }else{
        if(!bookable(input.start,now))throw new HttpError(400,'Выберите начало встречи в промежутке от 24 часов до 14 дней.');
        const plan=readPlan(reviewer,now);
        if(plan.closedDates.includes(bangkokDate(input.start)))throw new HttpError(409,'Дата закрыта в расписании. Сначала уберите исключение.');
        if(publication(reviewer,plan,now).byTime.has(input.start))throw new HttpError(409,'Это время уже опубликовано.');
        addManual(reviewer,input.start,input.requestId,now);
      }
    }else{
      const slot=resolveSlot(reviewer,input.id,now);
      if(!slot)throw new HttpError(409,'Час уже забронирован или недоступен.');
      db.prepare('UPDATE consultation_slots SET removed_at=? WHERE id=? AND reviewer_id=? AND removed_at IS NULL')
        .bind(now,input.id,reviewer).run();
    }
  });
}

function withGoogle(reviewer:string,current:ReturnType<typeof schedule>,hours:Interval[]|null) {
  if(!googleMode())return current;
  const counters=env.DB.prepare(`SELECT count(*) FILTER(WHERE j.state='pending') AS pending,
      count(*) FILTER(WHERE j.state='conflict') AS conflicts,
      count(*) FILTER(WHERE j.meet='failed') AS meetFailed
    FROM calendar_jobs j JOIN order_reviews r ON r.order_id=j.order_id
    WHERE j.state<>'closed' AND r.reviewer_id=?`).bind(reviewer).first();
  return {...current,google:{...counters,unavailable:hours===null},
    slots:current.slots.map(s=>s.state==='free'&&(!hours||conflicts(s.start,hours))?{...s,state:'busy'}:s)};
}

export async function visibleSchedule(reviewer:string){
  requireReviewer(reviewer);
  const hours=googleMode()?await googleHours():[];
  return withGoogle(reviewer,schedule(reviewer),hours);
}

// Only GET can read on behalf of the assigned reviewer. Mutations always
// authenticate the actor as that reviewer, including preview and withdrawal.
export async function readSchedule(actor:string){
  requireCalendar();
  if(activeReviewer(actor))return visibleSchedule(actor);
  const requireAdmin=()=>{
    if(!adminRoles(actor).admin)throw new HttpError(403,'Нет доступа к расписанию консультаций.');
  };
  requireAdmin();
  const reviewer=configuredReviewer();
  if(!reviewer||!activeReviewer(reviewer))
    throw new HttpError(503,'Расписание недоступно. Проверьте назначение исполнителя, его права и подтверждение почты.');
  const view=await visibleSchedule(reviewer);
  requireAdmin(); // Permissions may have changed during the Google request.
  return {
    readOnly:true, now:view.now,
    plan:{weekly:view.plan.weekly,closedDates:view.plan.closedDates},
    slots:view.slots.map(({start,state,weekly})=>({start,state,...(weekly?{weekly:true}:{})})),
    ...('google' in view?{google:{unavailable:view.google.unavailable}}:{}),
  };
}

type ScheduleRequest={action:'preview';starts:number[]}|{action:'publish';starts:number[];requestId:string}|
  ({action:'previewWeekly'|'weekly'}&SchedulePlan);

function datesBatch(reviewer:string,input:Extract<ScheduleRequest,{starts:number[]}>,now:number,plan:SchedulePlan,hours:Interval[]){
  const db=env.DB;
  const starts=input.starts.toSorted((a,b)=>a-b);
  if(new Set(starts).size!==starts.length)throw new HttpError(400,'Уберите повторяющееся время.');
  if(input.action==='publish'){
    const saved=db.prepare('SELECT result FROM consultation_batches WHERE reviewer_id=? AND request_id=?')
      .bind(reviewer,input.requestId).first<{result:string}>();
    if(saved){
      const previous:BatchItem[]=JSON.parse(saved.result);
      if(previous.length!==starts.length||previous.some(({start},i)=>start!==starts[i]))
        throw new HttpError(409,'Запрос уже использован для другого времени.');
      return previous;
    }
  }
  const {byTime}=publication(reviewer,plan,now);
  const busy=[...occupied(now,now+horizon),...hours];
  let next=0;
  const batch=starts.map((start):BatchItem=>{
    if(!bookable(start,now))return {start,state:'outside'};
    if(plan.closedDates.includes(bangkokDate(start)))return {start,state:'closed'};
    if(conflicts(start,busy))return {start,state:'busy'};
    if(byTime.has(start))return {start,state:'published'};
    if(start<next)return {start,state:'overlap'};
    next=start+duration+gap;
    if(input.action==='preview')return {start,state:'available'};
    addManual(reviewer,start,'batch:'+input.requestId+':'+start,now);
    return {start,state:'added'};
  });
  if(input.action==='publish'){
    db.prepare(`INSERT INTO consultation_batches(reviewer_id,request_id,result,created_at) VALUES(?,?,?,?)`)
      .bind(reviewer,input.requestId,JSON.stringify(batch),now).run();
  }
  return batch;
}

function weeklyBatch(reviewer:string,input:SchedulePlan&{action:'previewWeekly'|'weekly'},now:number,plan:SchedulePlan,hours:Interval[]){
  if(!weeklyValid(input.weekly))
    throw new HttpError(400,'Проверьте интервал. Встреча занимает час, между встречами нужно оставить 30 минут.');
  if(new Set(input.closedDates).size!==input.closedDates.length||input.closedDates.some(date=>!validException(date,now)))
    throw new HttpError(400,'Даты исключений должны отличаться и попадать в ближайшие 365 дней.');
  const next={version:input.version+1,weekly:input.weekly,closedDates:input.closedDates.toSorted()};
  if(input.version!==plan.version){
    if(input.action==='weekly'&&next.version===plan.version&&JSON.stringify(next)===JSON.stringify(plan))return [];
    throw new HttpError(409,'График изменился. Обновите расписание и проверьте его снова.');
  }
  const current=publication(reviewer,plan,now);
  const future=publication(reviewer,next,now);
  const busy=[...occupied(now,now+horizon),...hours];
  const starts=new Set([...future.times,...current.byTime.keys(),...future.byTime.keys()]);
  const batch=Array.from(starts).sort((a,b)=>a-b).map((start):BatchItem=>{
    const before=current.byTime.get(start),after=future.byTime.get(start);
    if(before&&!after)return {start,state:'withdrawn'};
    if(!after)return {start,state:'closed'};
    if(after.status||conflicts(start,busy))return {start,state:'busy'};
    if(before)return {start,state:'published'};
    return {start,state:input.action==='weekly'?'added':'available'};
  });
  if(input.action==='weekly'){
    env.DB.prepare(`INSERT INTO consultation_plans(reviewer_id,version,weekly,closed_dates)
      VALUES(?,?,?,?) ON CONFLICT(reviewer_id) DO UPDATE SET version=excluded.version,
      weekly=excluded.weekly,closed_dates=excluded.closed_dates`)
      .bind(reviewer,next.version,JSON.stringify(next.weekly),JSON.stringify(next.closedDates)).run();
  }
  return batch;
}

export async function planSchedule(reviewer:string,input:ScheduleRequest){
  requireReviewer(reviewer);
  const hours=googleMode()?await googleHours():[];
  if(!hours)throw new HttpError(503,'Google Календарь недоступен. Проверьте расписание позднее.');
  // Never wait for Google while holding SQLite. Refresh permissions and current
  // availability again when publishing, even if a preview was just displayed.
  const apply=()=>{
    requireReviewer(reviewer);
    const now=Date.now(),plan=readPlan(reviewer,now);
    const batch='starts' in input?datesBatch(reviewer,input,now,plan,hours):weeklyBatch(reviewer,input,now,plan,hours);
    return {...withGoogle(reviewer,schedule(reviewer),hours),batch};
  };
  return input.action==='publish'||input.action==='weekly'?env.DB.writeTransaction(apply):apply();
}
