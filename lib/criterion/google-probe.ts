import {randomBytes, randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {isProbeDatabase} from '../../db/sqlite.mjs';
import {env} from '../runtime';
import {systemNames, type CheckStep} from './admin-health-types';
import {calendarHash,googleMode} from './calendar-client';
import {googleConfig,googleProbeCalendar,type GoogleEvent} from './google-calendar';
import {conflicts,duration,horizon,minute,type Interval} from './schedule-rules';

type Calendar=ReturnType<typeof googleProbeCalendar>['api'];
type Probe={calendar_hash:string;event_id:string;start_at:number;target_at:number;lease:string;lease_until:number};
const labels=['Авторизация Google','Занятость календаря','Создание тестовой встречи',
  'Ссылка Google Meet','Перенос встречи','Удаление тестовой встречи'];
const leaseMs=120_000;
// Active workers use UUIDs. An empty lease allows manual retry after an error.
// This distinct lease protects a successful preview from an early manual retry.
const previewLease='preview',previewMs=5*minute;
const identifier=()=>randomBytes(16).toString('hex');

function candidate(busy:Interval[]){
  // Test outside the booking window, even if the provider ignores transparency.
  const first=Math.ceil((Date.now()+horizon)/duration)*duration+24*duration;
  for(let offset=0;offset<48;offset+=3){
    const from=first+offset*duration,to=from+2*duration;
    if(!conflicts(from,busy)&&!conflicts(to,busy))return {from,to};
  }
}

// An interrupted request leaves its opaque event ID for a later cleanup. No
// customer record, calendar address, conference URL or OAuth token is stored.
function claimPrevious(hash:string,manual:boolean){
  const db=env.DB;
  return db.writeTransaction(()=>{
    const row=db.prepare('SELECT * FROM calendar_probes WHERE id=1').first<Probe>();
    if(!row)return;
    if(row.calendar_hash!==hash)return 'changed';
    if(row.lease_until>Date.now()){
      if(row.lease===previewLease)return {preview:row};
      if(!manual||row.lease)return 'running';
    }
    const lease=randomUUID();
    db.prepare('UPDATE calendar_probes SET lease=?,lease_until=? WHERE id=1')
      .bind(lease,Date.now()+leaseMs).run();
    return {...row,lease};
  });
}
function reserve(hash:string,from:number,to:number){
  const event_id=identifier(),lease=randomUUID(),lease_until=Date.now()+leaseMs;
  const inserted=env.DB.prepare(`INSERT INTO calendar_probes
    (id,calendar_hash,event_id,start_at,target_at,lease,lease_until)
    VALUES(1,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
    .bind(hash,event_id,from,to,lease,lease_until).run();
  if(inserted.meta.changes)return {calendar_hash:hash,event_id,start_at:from,target_at:to,lease,lease_until};
}
function holds(row:Probe){
  return !!env.DB.prepare('SELECT 1 FROM calendar_probes WHERE id=1 AND event_id=? AND lease=? AND lease_until>?')
    .bind(row.event_id,row.lease,Date.now()).first();
}
function finish(row:Probe,removed:boolean){
  if(removed){
    return !!env.DB.prepare('DELETE FROM calendar_probes WHERE id=1 AND event_id=? AND lease=?')
      .bind(row.event_id,row.lease).run().meta.changes;
  }
  env.DB.prepare("UPDATE calendar_probes SET lease='',lease_until=? WHERE id=1 AND event_id=? AND lease=?")
    .bind(Date.now()+300_000,row.event_id,row.lease).run();
  return false;
}
async function read(api:Calendar,row:Probe) {
  const event=await api.get(row.event_id);
  if(event&&(!event.owned || event.id!==row.event_id ||
      ![row.start_at,row.target_at].includes(event.start)||event.end!==event.start+duration))
    throw new Error('Unexpected test event');
  return event;
}
async function cleanup(api:Calendar,row:Probe,uncertain=false){
  let absent=false;
  try{
    for(let i=0;i<3;i++){
      if(i)await wait(300*i);
      try{
        const event=await read(api,row);
        if(event){
          if(!holds(row))break;
          try{await api.remove(row.event_id,event.etag);}catch{ /* verify a lost reply below */ }
          if(await read(api,row))continue;
        }else if(uncertain)continue;
        // A 404 alone may indicate lost access to the calendar.
        await api.busy(row.start_at,row.target_at+duration);
        absent=true;
        break;
      }catch{ /* Never try an unconditional DELETE, even after an ETag conflict. */ }
    }
  }finally{finish(row,absent);}
  return absent;
}

// Wake at the exact deadline. SQLite remains authoritative across processes,
// restarts and the regular recovery sweep, even if a timer fires too early.
let wakeup:ReturnType<typeof setTimeout>|undefined;
function wakeAt(deadline:number){
  clearTimeout(wakeup);
  wakeup=setTimeout(()=>void recoverCalendarProbe().catch(()=>{}),Math.max(0,deadline-Date.now())).unref();
}

function keepPreview(row:Probe){
  const now=Date.now(),deadline=now+previewMs;
  const saved=env.DB.prepare(`UPDATE calendar_probes SET lease=?,lease_until=?
    WHERE id=1 AND event_id=? AND lease=? AND lease_until>?`)
    .bind(previewLease,deadline,row.event_id,row.lease,now).run();
  if(!saved.meta.changes)return;
  wakeAt(deadline);
  return deadline;
}

// Called on startup and by the existing calendar timer. Recovery only cleans
// marked test meetings and never creates a new event.
export async function recoverCalendarProbe(){
  if(isProbeDatabase()||!googleMode())return;
  const hash=calendarHash(),config=googleConfig();
  if(!config||!hash)return;
  const pending=env.DB.prepare('SELECT lease,lease_until FROM calendar_probes WHERE id=1 AND calendar_hash=?')
    .bind(hash).first<Pick<Probe,'lease'|'lease_until'>>();
  if(!pending)return;
  if(pending.lease_until>Date.now()){
    if(pending.lease===previewLease)wakeAt(pending.lease_until);
    return;
  }
  const old=claimPrevious(hash,false);
  if(old&&typeof old==='object'&&'event_id' in old)await cleanup(googleProbeCalendar(config).api,old);
}

async function move(api:Calendar,row:Probe,initial:GoogleEvent){
  let event=initial;
  for(let i=0;i<2;i++){
    if(event.start!==row.start_at||!holds(row))break;
    try{await api.move(row.event_id,event.etag,row.target_at);}catch{ /* re-read before repeating */ }
    const current=await read(api,row);
    if(!current)break;
    if(current.start===row.target_at)return current;
    event=current;
  }
}

export async function runGoogleProbe():Promise<CheckStep[]>{
  if(!googleMode()||isProbeDatabase())return [{
    label:systemNames.googleCalendar,status:'skipped',detail:'Настоящий календарь отключён. Временная встреча не создавалась.',
  }];
  const steps:CheckStep[]=labels.map(label=>({label,status:'skipped',detail:'Предыдущий шаг не завершён.'}));
  const mark=(index:number,status:CheckStep['status'],detail:string)=>{steps[index]={label:labels[index],status,detail};};
  const pass=(index:number,detail:string)=>mark(index,'passed',detail);
  const fail=(index:number,detail:string)=>mark(index,'failed',detail);
  const scheduled=(startAt:number,deleteAt:number)=>{
    steps[5]={label:labels[5],status:'scheduled',calendarPreview:{startAt,deleteAt},
      detail:'Сервис автоматически удалит встречу через 5 минут после проверки. Вкладку можно закрыть.'};
  };
  const config=googleConfig(),hash=calendarHash();
  if(!config||!hash){
    fail(0,'Проверьте параметры OAuth и идентификатор календаря в переменных запуска.');
    return steps;
  }
  const {api,authorize}=googleProbeCalendar(config);
  let row:Probe|undefined,observed=false,rejected=false;
  try{
    fail(0,'Не удалось получить доступ. Проверьте клиента OAuth и повторно авторизуйте владельца календаря.');
    await authorize();
    pass(0,'Google выдал новый токен доступа.');
    fail(1,'Проверьте ID календарей и разрешение на чтение занятости.');
    const now=Date.now();
    const busy=await api.busy(now,now+horizon+4*24*duration);
    pass(1,'Google подтвердил доступ к занятости всех настроенных календарей.');
    fail(2,'Не удалось подготовить проверку. Проверьте доступ к базе данных.');
    const previous=claimPrevious(hash,true);
    if(previous==='running'){
      fail(2,'Проверка уже выполняется. Дождитесь её завершения.');
      return steps;
    }
    if(previous==='changed'){
      fail(2,'Осталась незавершённая проверка в другом календаре. Восстановите прежнее подключение для очистки.');
      return steps;
    }
    if(previous&&'preview' in previous){
      mark(2,'skipped','Пока доступна предыдущая тестовая встреча, новая не создаётся.');
      mark(3,'skipped','Откройте ссылку Meet в предыдущей встрече.');
      mark(4,'skipped','Повторный запуск не меняет время встречи и срок удаления.');
      scheduled(previous.preview.target_at,previous.preview.lease_until);
      return steps;
    }
    if(previous&&!await cleanup(api,previous)){
      fail(2,'Не удалось убрать прошлую тестовую встречу. Новая не создавалась.');
      fail(5,'Проверьте доступ к календарю и событие «Проверка Criterion». Повторите тест после исправления.');
      return steps;
    }
    const times=candidate(busy);
    if(!times){fail(2,'Не нашлось двух свободных часов для проверки вне окна записи.');return steps;}
    row=reserve(hash,times.from,times.to);
    if(!row){
      fail(2,'Проверка уже выполняется. Дождитесь её завершения.');
      return steps;
    }
    const requestId=identifier();
    fail(2,'Google не подтвердил создание встречи. Проверьте право изменять события календаря.');
    try{rejected=await api.insert(row.event_id,row.start_at,requestId)==='rejected';}catch{ /* reconcile by the same ID */ }
    if(rejected){
      fail(2,'Google отклонил создание встречи. Проверьте права на изменение событий и доступность Meet для календаря.');
      mark(5,'skipped','Встреча не создана. Удалять нечего.');
      return steps;
    }
    let event=await read(api,row);
    if(!event||event.start!==row.start_at)return steps;
    observed=true;
    pass(2,'Создана закрытая встреча без участников и напоминаний.');
    fail(3,'Google не подтвердил ссылку Meet. Проверьте возможность создания видеовстреч в этом календаре.');
    for(const delay of [250,500,1000,1500]){
      if(event.meet!=='pending')break;
      await wait(delay);
      event=await read(api,row);
      if(!event||event.start!==row.start_at)return steps;
    }
    const room=event.meetRequest===requestId&&event.meet==='ready'?event.url:null;
    if(room)pass(3,'Google создал ссылку Meet для этой встречи.');
    else if(event.meet==='pending')fail(3,'Google не успел подготовить ссылку. Повторите проверку позже.');
    fail(4,'Не удалось подтвердить новое время встречи.');
    const moved=await move(api,row,event);
    if(!moved)return steps;
    if(room&&!(moved.meetRequest===requestId&&moved.url===room ||
        moved.meetRequest===null&&moved.unverifiedRoom===room)){
      fail(4,'Время изменилось, но Google не подтвердил сохранение ссылки Meet.');
    }else{
      pass(4,room?'Время изменилось, ссылка Meet сохранилась.':'Google подтвердил новое время встречи.');
      if(room){
        const deadline=keepPreview(row);
        if(deadline){
          scheduled(row.target_at,deadline);
          row=undefined; // The recovery worker owns cleanup from here on.
        }
      }
    }
  }catch{ /* Only the predefined stage messages may enter reports. */ }
  finally{
    if(row&&rejected)finish(row,true);
    else if(row){
      fail(5,'Удаление не подтверждено. Сервис повторит очистку. Проверьте событие «Проверка Criterion» в календаре.');
      try{
        if(await cleanup(api,row,!observed))pass(5,'Проверили календарь после удаления. Тестовой встречи больше нет.');
      }catch{ /* A stale lease is recovered by the timer. */ }
    }
  }
  return steps;
}
