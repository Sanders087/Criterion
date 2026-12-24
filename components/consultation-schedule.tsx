'use client';

import {useCallback, useEffect, useEffectEvent, useRef, useState} from 'react';
import {CalendarDays, CheckCircle2, ChevronDown, RefreshCw, Video} from 'lucide-react';
import {appointmentInstant, appointmentWallTime} from '../lib/criterion/appointment-time';
import type {BatchItem,SchedulePlan} from '../lib/criterion/availability';
import {asClientError, requestJson, type ApiError} from '../lib/criterion/client-session';
import type {BookingMethod as Method, ServiceOrder} from '../lib/criterion/packages';
import {CriterionError} from './criterion-error';
import {SchedulePlanner, ScheduleSummary} from './schedule-planner';
import './consultation-schedule.css';

const bangkok = 'Asia/Bangkok';
const hour = 3600000;
const day = 24 * hour;
const methods:Record<Method,string> = {
  meet: 'Google Meet', teams: 'Microsoft Teams', telemost: 'Яндекс Телемост',
  whatsapp: 'WhatsApp', telegram: 'Telegram',
};
const states = {free:'Свободно', busy:'Недоступно', booked:'Забронировано', pending:'Подтверждается'};
type Slot = {id:string; start:number};
type PublishedHour = {id?:string; start:number; state:keyof typeof states; weekly?:boolean};
type Schedule = {
  readOnly?:false;
  slots:(Slot & PublishedHour)[];
  plan:SchedulePlan;
  batch?:BatchItem[];
  now:number;
  google?:{unavailable:boolean;pending:number;conflicts:number;meetFailed:number};
};
type ScheduleView = {
  readOnly:true;
  slots:PublishedHour[];
  plan:Pick<SchedulePlan,'weekly'|'closedDates'>;
  now:number;
  google?:{unavailable:boolean};
};
type Choice = {slotId:string; method:Method; zone:string; requestId:string};
type Booking = {start:number; method:Method; zone:string} & (
  {status:'scheduled'|'completed'|'no_show'|'manual_review'} | {status:'pending'; slotId:string; requestId:string}
);
const notifications = {
  pending:'Письмо о переносе в очереди.',
  sending:'Проверяем отправку письма о переносе.',
  accepted:'Тестовый почтовый сервис принял письмо о переносе.',
  failed:'Проверка отправки письма о переносе не удалась.',
  cancelled:'Отправка письма о переносе отменена.',
};
type Availability = {
  slots:Slot[]; now:number; booking:Booking|null; version:number;
  canReschedule:boolean; canCancel:boolean; cancelled:boolean;
  canMarkNoShow:boolean; noShowCount:number; freeRescheduleAvailable:boolean;
  notification?:keyof typeof notifications;
  google?:NonNullable<ServiceOrder['google']>&{unavailable:boolean;meetingUrl?:string|null};
};
type BookingResult = Availability & {order:ServiceOrder};
type Change = {version:number; requestId:string} & (
  {action:'cancel'|'no_show'} | {action:'reschedule';slotId:string}
);

export function missedConsultation(status:string) {
  return status==='no_show'||status==='manual_review';
}

function dateTime(start:number, zone:string) {
  return new Intl.DateTimeFormat('ru-RU', {
    day:'numeric', month:'long', hour:'2-digit', minute:'2-digit', timeZone:zone,
  }).formatRange(start,start+hour);
}

function LocalTime({start,zone}:{start:number;zone:string}) {
  return <time dateTime={new Date(start).toISOString()}>{dateTime(start,zone)}</time>;
}

export {bangkok as reviewerZone, methods as consultationMethods, LocalTime as ConsultationTime};

// Poll only on visible pages. A stale read must never overwrite a later mutation.
function useCalendar<T extends {google?:unknown}>(url:string) {
  const [data,setData] = useState<T|null>(null);
  const [problem,setProblem] = useState<ApiError|null>(null);
  const [saving,setSaving] = useState(false);
  const read = useRef<AbortController|null>(null);
  const write = useRef<AbortController|null>(null);
  const refresh = useCallback(async (clearError = false) => {
    if (write.current || read.current) return;
    const controller = new AbortController();
    read.current = controller;
    try {
      const result = await requestJson<T>(url,{
        cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]),
      },'open');
      if (controller.signal.aborted) return;
      setData(result);
      setProblem(current=>clearError || current?.operation==='open' || (current?.operation==='save'&&!current.status) ? null : current);
    } catch (cause) {
      if (controller.signal.aborted) return;
      const error = asClientError(cause,'open');
      // A stale timetable must not present selectable hours or an old Meet link.
      setData(current=>current?.google||(current&&'readOnly' in current&&current.readOnly)||[401,403,404].includes(error.status)?null:current);
      setProblem(error);
    } finally {
      if (read.current===controller) read.current=null;
    }
  },[url]);

  useEffect(()=>{
    function poll() { if (!document.hidden) void refresh(); }
    const initial = setTimeout(()=>void refresh(),0);
    const timer = setInterval(poll,30000);
    document.addEventListener('visibilitychange',poll);
    window.addEventListener('pageshow',poll);
    window.addEventListener('online',poll);
    return ()=>{
      clearTimeout(initial);
      clearInterval(timer);
      document.removeEventListener('visibilitychange',poll);
      window.removeEventListener('pageshow',poll);
      window.removeEventListener('online',poll);
      read.current?.abort();
      read.current=null;
      write.current?.abort();
      write.current=null;
    };
  },[refresh]);

  async function save<R extends T = T>(body:object, method:'POST'|'DELETE'|'PATCH'='POST') {
    if (write.current) return;
    read.current?.abort();
    read.current=null;
    const controller = new AbortController();
    write.current=controller;
    setSaving(true);
    setProblem(null);
    try {
      const result = await requestJson<R>(url,{
        method,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(45000)]),
        headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      },'save');
      if (controller.signal.aborted) return;
      setData(result);
      return result;
    } catch (cause) {
      if (controller.signal.aborted) return;
      const error = asClientError(cause,'save');
      setData(current=>current?.google||[401,403,404].includes(error.status)?null:current);
      setProblem(error);
    } finally {
      if (!controller.signal.aborted) {
        write.current=null;
        setSaving(false);
      }
    }
    // A competing booking or a lost response may have changed the schedule.
    if (!controller.signal.aborted) void refresh();
  }
  return {data,problem,saving,save,refresh};
}

function Refresh({disabled,refresh}:{disabled:boolean;refresh:(clear:boolean)=>void}) {
  return <button type="button" className="calendar-refresh" disabled={disabled}
    onClick={()=>refresh(true)} aria-label="Обновить расписание" title="Обновить расписание">
    <RefreshCw size={16} aria-hidden="true"/>
  </button>;
}

function GoogleScheduleStatus({google}:{google:{unavailable:boolean;pending?:number;conflicts?:number;meetFailed?:number}}) {
  const {unavailable,pending=0,conflicts=0,meetFailed=0}=google;
  return <div className="calendar-google" role="status" data-unavailable={unavailable}>
    {unavailable?<strong>Google Календарь недоступен. Новые записи временно приостановлены.</strong>:
      <strong>Занятость сверена с Google Календарём</strong>}
    {pending>0&&<p>Записей в обработке — {pending}.</p>}
    {conflicts>0&&<p>Расхождений с Google — {conflicts}.</p>}
    {meetFailed>0&&<p>Не удалось создать ссылку Meet для встреч — {meetFailed}.</p>}
    {(conflicts>0||meetFailed>0)&&<p>Откройте нужную задачу и нажмите «Проверить в Google» в разделе консультации.</p>}
  </div>;
}

const publicationModes = [
  ['single','Один час'],['dates','По датам'],['weekly','По неделям'],
] as const;

function Publication() {
  const {data,problem,saving,save,refresh} = useCalendar<Schedule|ScheduleView>('/api/admin/schedule');
  const [mode,setMode] = useState<typeof publicationModes[number][0]>('single');
  const [wall,setWall] = useState('');
  const [requestId,setRequestId] = useState('');
  const [notice,setNotice] = useState('');
  let start:number|null = null;
  if (wall) {
    try { start=Date.parse(appointmentInstant(wall,bangkok)); }
    catch { /* The native picker may not have a complete value yet. */ }
  }

  async function publish(at:number) {
    setNotice('');
    const updated=await save<Schedule>({start:at,requestId});
    if (updated) {
      setWall('');
      const published=updated.slots.find(slot=>slot.start===at);
      setNotice(updated.google&&published?.state!=='free'?
        'Время сохранено. До подтверждения доступности клиенты его не увидят.':
        'Время опубликовано. '+dateTime(at,bangkok)+' по Бангкоку.');
    }
  }
  async function remove(slot:PublishedHour) {
    if(!slot.id||data?.readOnly)return;
    setNotice('');
    if (await save({id:slot.id},'DELETE')) setNotice('Время снято с публикации.');
  }
  return <div className="calendar-content">
    <div className="calendar-row">
      <p className="calendar-hint">Бангкок (UTC+7) · на 4 часа впереди Москвы.{data&&!data.google&&' Учебный календарь.'}</p>
      <Refresh disabled={saving} refresh={refresh}/>
    </div>
    {data?.google&&<GoogleScheduleStatus google={data.google}/>}
    <p className="calendar-hint">Консультация длится час. Перерыв между встречами — 30 минут. Записаться можно на ближайшие 14 дней, минимум за сутки до встречи.</p>
    {!data&&!problem&&<p role="status">Загружаем расписание…</p>}
    {data?.readOnly?<ScheduleSummary plan={data.plan}/>:<>
    {data&&!data.google?.unavailable&&<div className="calendar-modes" role="group" aria-label="Как открыть запись">
      {publicationModes.map(([key,label])=><button type="button" key={key} aria-pressed={mode===key}
        disabled={saving} onClick={()=>{setMode(key); setNotice('');}}>{label}</button>)}
    </div>}
    {mode==='single'&&data&&!data.google?.unavailable&&<form className="calendar-form" onSubmit={event=>{
      event.preventDefault();
      if (start!==null) void publish(start);
    }}>
      <label>Начало по Бангкоку
        <input aria-label="Начало по Бангкоку" type="datetime-local" value={wall} required disabled={saving}
          min={appointmentWallTime(Math.ceil((data.now+day)/60000)*60000,bangkok)}
          max={appointmentWallTime(data.now+14*day,bangkok)}
          onChange={event=>{setWall(event.target.value); setRequestId(crypto.randomUUID()); setNotice('');}}/>
      </label>
      <button type="submit" className="button primary" disabled={saving||start===null}>Опубликовать время</button>
    </form>}
    {mode==='single'&&start!==null&&<p className="calendar-hint"><LocalTime start={start} zone="Europe/Moscow"/> по Москве</p>}
    {mode!=='single'&&<SchedulePlanner key={mode} weekly={mode==='weekly'} data={data} saving={saving}
      save={body=>save<Schedule>(body)} onNotice={setNotice}/>}
    </>}
    <CriterionError error={problem}/>
    {notice&&data&&!data.readOnly&&!data.google?.unavailable&&<p className="calendar-success" role="status">{notice}</p>}
    {data&&!data.google?.unavailable&&data.slots.length===0&&<p className="calendar-empty">Опубликованных часов пока нет.</p>}
    {!data?.google?.unavailable&&!!data?.slots.length&&<>
    <div className="calendar-row">
      <strong>Расписание</strong>
      <span className="calendar-hint">Свободно {data.slots.filter(slot=>slot.state==='free').length} из {data.slots.length}</span>
    </div>
    <ul className="calendar-published" aria-label="Опубликованное время">
      {data.slots.map(slot=><li key={slot.start} data-slot-at={new Date(slot.start).toISOString()} data-state={slot.state}>
        <LocalTime start={slot.start} zone={bangkok}/>
        <span>{states[slot.state]}{slot.weekly&&' · каждую неделю'}</span>
        {!data.readOnly&&slot.id&&(slot.state==='free'||slot.state==='busy')&&<button type="button"
          disabled={saving} onClick={()=>void remove(slot)}
          aria-label={'Снять с публикации '+dateTime(slot.start,bangkok)}>Снять с публикации</button>}
      </li>)}
    </ul></>}
  </div>;
}

export function ScheduleManager() {
  const [open,setOpen]=useState(false);
  return <details className="consultation-schedule ym-hide-content" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><CalendarDays size={19} aria-hidden="true"/>Время консультаций<ChevronDown size={18} aria-hidden="true"/></summary>
    {open&&<Publication/>}
  </details>;
}

function SlotPicker({slots,zone,active,pick,disabled}:{
  slots:Slot[]; zone:string; active?:string; pick:(slot:Slot)=>void; disabled:boolean;
}) {
  const date = new Intl.DateTimeFormat('ru-RU',{timeZone:zone,weekday:'long',day:'numeric',month:'long'});
  const time = new Intl.DateTimeFormat('ru-RU',{timeZone:zone,hour:'2-digit',minute:'2-digit'});
  const groups = new Map<string,Slot[]>();
  for (const slot of slots) {
    const key = date.format(slot.start);
    const group = groups.get(key);
    if (group) group.push(slot);
    else groups.set(key,[slot]);
  }
  return <div className="calendar-days">
    {Array.from(groups,([label,entries])=><div key={label} role="group" aria-label={label}>
      <p>{label}</p>
      <div className="calendar-options">
        {entries.map(slot=>{
          const iso=new Date(slot.start).toISOString();
          return <button type="button" key={slot.id} data-slot-at={iso} aria-pressed={slot.id===active}
            disabled={disabled} onClick={()=>pick(slot)}>
            <time dateTime={iso}>{time.format(slot.start)}</time>
          </button>;
        })}
      </div>
    </div>)}
  </div>;
}

function Summary({start,zone}:{start:number;zone:string}) {
  return <div className="calendar-summary">
    <strong><LocalTime start={start} zone={zone}/></strong>
    <p className="calendar-hint">Ваш часовой пояс · {zone}</p>
    {zone!==bangkok&&<p className="calendar-hint">У Андрея в Бангкоке · <LocalTime start={start} zone={bangkok}/></p>}
  </div>;
}

// The chat learns of order changes faster than the schedule poll. Fetch the
// matching booking immediately, including when a meeting was moved elsewhere.
function useBooking(order:ServiceOrder) {
  const calendar=useCalendar<Availability>('/api/service-orders/'+encodeURIComponent(order.id)+'/booking');
  const {refresh}=calendar;
  const loadedVersion=calendar.data?.version;
  useEffect(()=>{
    if (loadedVersion===undefined || loadedVersion>=order.version) return;
    const timer=setTimeout(()=>void refresh(),0);
    return ()=>clearTimeout(timer);
  },[order.version,loadedVersion,refresh]);
  return calendar;
}

// Keep newly mounted confirmation buttons above the floating help control.
function revealConfirmation(button:HTMLButtonElement|null){
  if(button && window.matchMedia('(max-width: 600px)').matches)
    button.scrollIntoView({block:'nearest',behavior:'instant'});
}

function MeetingActions({data,zone,reviewer=false,disabled,confirm}:{
  data:Availability; zone:string; reviewer?:boolean; disabled:boolean; confirm:(change:Change)=>void;
}) {
  const [change,setChange]=useState<Change|null>(null);
  const {booking,version}=data;
  if (!booking) return null;
  const missed=missedConsultation(booking.status);
  if (!missed&&booking.status!=='scheduled') return null;
  const free=booking.status==='no_show'&&data.freeRescheduleAvailable;
  const canReschedule=data.canReschedule&&(!missed||reviewer||free);
  const canCancel=!reviewer&&!missed&&data.canCancel;
  const canMark=reviewer&&!missed&&data.canMarkNoShow;
  if (!canReschedule&&!canCancel&&!canMark) {
    if (missed||reviewer) return null;
    return <p className="calendar-hint">{booking.start>data.now&&booking.start-data.now<day?
      'До начала меньше 24 часов. Чтобы изменить запись, напишите Андрею в чат.':
      'Если нужно изменить запись, напишите Андрею в чат.'}</p>;
  }
  const moving=canReschedule&&change?.action==='reschedule';
  const cancelling=canCancel&&change?.action==='cancel';
  const marking=canMark&&change?.action==='no_show';
  const chosen=moving?data.slots.find(slot=>slot.id===change.slotId):undefined;
  if (!moving&&!cancelling&&!marking) return <div className="calendar-changes">
    {!reviewer&&!missed&&<p className="calendar-hint">Перенос и отмена доступны за 24 часа до встречи или раньше. Позже можно написать Андрею в чат.</p>}
    {reviewer&&missed&&<p>{booking.status==='manual_review'?
      'Повторная неявка. Обсудите решение с клиентом в чате. Если согласовали новую встречу, перенесите её вручную.':
      'Клиент может один раз перенести встречу бесплатно. Вы также можете выбрать новый час по договорённости с клиентом.'}</p>}
    <div className="calendar-actions">
      {canReschedule&&<button type="button" className="button secondary" disabled={disabled}
        onClick={()=>setChange({action:'reschedule',version,slotId:'',requestId:crypto.randomUUID()})}>
        {free&&!reviewer?'Перенести бесплатно':'Перенести встречу'}
      </button>}
      {canCancel&&<button type="button" className="button secondary" disabled={disabled}
        onClick={()=>setChange({action:'cancel',version,requestId:crypto.randomUUID()})}>Отменить встречу</button>}
      {canMark&&<button type="button" className="button secondary" disabled={disabled}
        onClick={()=>setChange({action:'no_show',version,requestId:crypto.randomUUID()})}>Отметить неявку</button>}
    </div>
  </div>;

  return <div className="calendar-changes">
    {marking?<div className="calendar-comparison">
      <strong>Клиент пропустил встречу <LocalTime start={booking.start} zone={zone}/>?</strong>
      <p>{data.noShowCount===0?
        'Клиент получит один бесплатный перенос. Он сможет выбрать новый час в чате.':
        'Это повторная неявка. Обсудите дальнейшие действия с клиентом в чате. Заказ останется открытым.'}</p>
    </div>:moving?<><strong>Выберите новое время · {zone}</strong>
      <p className="calendar-hint">{free?'Бесплатный перенос учитывается только после успешной записи.':
        missed?'Подтвердите время, согласованное с клиентом.':'До подтверждения прежняя запись сохранится.'}</p>
      {data.slots.length>0?<SlotPicker slots={data.slots} zone={zone} active={chosen?.id} disabled={disabled}
        pick={slot=>setChange({action:'reschedule',version,slotId:slot.id,requestId:crypto.randomUUID()})}/>:
        <p role="status">{reviewer?'Опубликуйте другой час в разделе «Мои задачи».':'Других часов пока нет. Напишите Андрею в чат или проверьте позже.'}</p>}
      {change.slotId&&!chosen&&<p role="status">Этот час уже недоступен. Выберите другой.</p>}
      {chosen&&<div className="calendar-comparison">
        <p>{missed?'Пропущенная встреча':'Сейчас'} · <LocalTime start={booking.start} zone={zone}/></p>
        <p>После переноса · <strong><LocalTime start={chosen.start} zone={zone}/></strong></p>
        {reviewer&&<p className="calendar-hint">{data.google?
          'После подтверждения в Google новое время появится в чате, а клиенту уйдёт письмо.':
          'Клиент увидит перенос в чате. Отправка письма имитируется.'}</p>}
      </div>}
    </>:<>
      <strong>Отменить встречу <LocalTime start={booking.start} zone={zone}/>?</strong>
      <p>Этот час станет доступен другим клиентам. Вы сможете записаться заново. Деньги автоматически не возвращаются.</p>
    </>}
    <div className="calendar-actions">
      <button type="button" className="button secondary" disabled={disabled} onClick={()=>setChange(null)}>Оставить как есть</button>
      {change&&(cancelling||marking||chosen)&&<button ref={revealConfirmation} type="button" className="button primary" disabled={disabled}
        onClick={()=>confirm(change)}>{marking?'Подтвердить неявку':cancelling?'Подтвердить отмену':'Подтвердить перенос'}</button>}
    </div>
  </div>;
}

function GoogleMeeting({data,reviewer=false}:{data:Availability;reviewer?:boolean}) {
  const {google,booking}=data;
  if (!google) return null;
  if (google.sync==='conflict') return <p className="calendar-google" role="status" data-sync="conflict">
    {reviewer?'Запись в Google расходится с заказом. Сверьте время встречи в календаре и в Criterion, затем повторите проверку.':
      'Уточняем время у Андрея. Дождитесь подтверждения в чате.'}
  </p>;
  if (google.sync==='pending') return <p className="calendar-google" role="status" data-sync="pending">
    {reviewer?'Проверяем запись в Google. До подтверждения изменить её нельзя.':
      'Статус обновится автоматически. Повторять запрос не нужно.'}
  </p>;
  if(!booking||booking.status!=='scheduled'||google.sync!=='synced')return null;
  if(booking.method!=='meet')return <p className="calendar-hint">{reviewer?
    'Передайте клиенту ссылку или контакт для связи в чате.':'Андрей пришлёт ссылку или контакт в чат.'}</p>;
  if (google.meet==='ready'&&google.meetingUrl&&/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(google.meetingUrl))
    return <a className="button primary calendar-join" href={google.meetingUrl} target="_blank" rel="noopener noreferrer"
      referrerPolicy="no-referrer"><Video size={18} aria-hidden="true"/>Войти в Google Meet</a>;
  if (google.meet==='failed'||google.meet==='ready') return <p className="calendar-google" role="status" data-meet="failed">
    {reviewer?'Ссылка Google Meet недоступна. Нажмите «Проверить в Google» для повторной попытки.':
      'Ссылка для звонка пока недоступна. Уточните у Андрея в чате, как подключиться.'}
  </p>;
  return <p className="calendar-hint" role="status" data-meet="pending">Ссылка готовится. Она появится здесь автоматически.</p>;
}

function GoogleUnavailable({reviewer=false}:{reviewer?:boolean}){
  return <p className="calendar-google" role="status" data-unavailable="true">
    {reviewer?'Google Календарь недоступен. Проверьте подключение и повторите попытку.':
      'Расписание временно недоступно. Обновите его позже или напишите Андрею в чат.'}
  </p>;
}

function canChange(data:Availability){
  return !data.google||(!data.google.unavailable&&data.google.sync==='synced');
}

export function ReviewerBooking({order,busy,refreshOrder}:{
  order:ServiceOrder; busy:boolean; refreshOrder:(message?:string)=>void;
}) {
  const {data:loaded,problem,saving,save,refresh}=useBooking(order);
  const data=loaded&&loaded.version>=order.version?loaded:null;
  const reported=useRef(order.version);
  const sync=useEffectEvent(()=>{
    if (data&&data.version>order.version&&data.version>reported.current&&!busy) {
      reported.current=data.version;
      refreshOrder();
    }
  });
  useEffect(()=>sync(),[data,busy]);
  async function applyChange(change:Change) {
    if (change.action==='cancel') return;
    const result=await save<BookingResult>(change,'PATCH');
    if (result) {
      reported.current=result.version;
      refreshOrder(result.google?.sync==='pending'?'Проверяем запись в Google.':
        result.google?.sync==='conflict'?'Время требует сверки с Google.':
        change.action==='no_show'?'Неявка отмечена. В чат добавлено сообщение.':'Встреча перенесена. В чат добавлено новое время.');
    }
  }
  async function checkGoogle(version:number){
    const result=await save<BookingResult>({action:'sync',version,requestId:crypto.randomUUID()},'PATCH');
    if(result){
      reported.current=result.version;
      refreshOrder();
    }
  }
  return <div className="calendar-reviewer" data-booking-status={data?.booking?.status}>
    <div className="calendar-row">
      <p className="calendar-hint">{data?.google?'Google Календарь':data?
        'Учебный календарь. Настоящие письма не отправляются.':'Расписание консультации'}</p>
      <Refresh disabled={busy||saving} refresh={refresh}/>
    </div>
    <CriterionError error={problem}/>
    {data?.google?.unavailable&&<GoogleUnavailable reviewer/>}
    {data&&<GoogleMeeting data={data} reviewer/>}
    {data?.google&&(data.booking||data.google.sync!=='idle')&&data.booking?.status!=='completed'&&
      <button type="button" className="button secondary calendar-check" disabled={busy||saving||data.version!==order.version}
        onClick={()=>void checkGoogle(data.version)}>Проверить в Google</button>}
    {data?.notification&&<p data-notification={data.notification} role="status">
      {data.google&&data.notification==='accepted'?'Почтовый сервис принял письмо о переносе.':notifications[data.notification]}
    </p>}
    {data&&data.version===order.version&&canChange(data)&&<MeetingActions key={data.version} data={data} zone={bangkok}
      reviewer disabled={busy||saving||problem?.operation==='open'} confirm={applyChange}/>}
  </div>;
}

export function ConsultationBooking({order,onBooked}:{order:ServiceOrder;onBooked:(order:ServiceOrder)=>void}) {
  const {data:loaded,problem,saving,save,refresh}=useBooking(order);
  const data=loaded&&loaded.version>=order.version?loaded:null;
  const [draft,setSelection]=useState<(Choice&{version:number})|null>(null);
  const selection=draft&&draft.version===data?.version?draft:null;
  const booked=data?.booking;
  const uncertain=data?.google?.sync==='pending'||data?.google?.sync==='conflict';
  const zone=Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const selected=data?.slots.find(slot=>slot.id===selection?.slotId);
  async function book({slotId,method,requestId,zone}:Choice) {
    const result=await save<BookingResult>({slotId,method,zone,requestId,...(data?.cancelled?{version:data.version}:{})});
    if (result) {setSelection(null);onBooked(result.order);}
  }
  async function changeBooking(change:Change) {
    if (change.action==='no_show') return;
    const result=await save<BookingResult>(change,'PATCH');
    if (result) onBooked(result.order);
  }

  return <section className="consultation-booking" aria-label="Запись на консультацию">
    <div className="calendar-row">
      <h3><CalendarDays size={18} aria-hidden="true"/>Консультация · 60 минут</h3>
      <Refresh disabled={saving} refresh={refresh}/>
    </div>
    {data&&!data.google&&<p className="calendar-hint">Учебный календарь. Настоящая встреча и ссылка для звонка не создаются.</p>}
    {data?.google?.unavailable&&<GoogleUnavailable/>}
    {!data&&!problem&&<p role="status">Загружаем расписание…</p>}
    <CriterionError error={problem}/>
    {data?.cancelled&&!booked&&!uncertain&&!data.google?.unavailable&&<p role="status">Встреча отменена. Вы можете выбрать новое время.</p>}
    {data&&!booked&&uncertain&&<GoogleMeeting data={data}/>}
    {booked?<><div className="calendar-confirmed" role="status" data-booking-status={booked.status} data-sync={data.google?.sync}>
      <strong>{data.google?.sync==='conflict'?'Время уточняется':
        booked.status==='pending'||uncertain?'Проверяем запись':
        booked.status==='completed'?'Консультация проведена':
        booked.status==='no_show'?'Вы пропустили встречу':
        booked.status==='manual_review'?'Повторная неявка':
        <><CheckCircle2 size={18} aria-hidden="true"/>Вы записаны на консультацию</>}</strong>
      {uncertain&&<p className="calendar-hint">{booked.status==='pending'?'Выбранное время':'Время в заказе'}</p>}
      <Summary start={booked.start} zone={zone}/>
      <p>{methods[booked.method]}</p>
      <GoogleMeeting data={data}/>
      {!uncertain&&booked.status==='no_show'&&data.freeRescheduleAvailable&&<p>Вы можете один раз бесплатно выбрать новое время консультации.</p>}
      {!uncertain&&booked.status==='manual_review'&&<p>Напишите Андрею в чат. Он решит с вами, как поступить дальше.</p>}
      {booked.status==='pending'&&!data.google&&<>
        <p className="calendar-hint">Время зарезервировано. Проверьте подтверждение ещё раз.</p>
        <button type="button" className="button secondary" disabled={saving}
          onClick={()=>void book(booked)}>Проверить запись</button>
      </>}
    </div>
    {canChange(data)&&<MeetingActions key={data.version} data={data} zone={zone}
      disabled={saving||problem?.operation==='open'} confirm={changeBooking}/>}
    </>:data&&!uncertain&&!data.google?.unavailable&&<>
      {data.slots.length===0?
        <p className="calendar-empty" role="status">Пока нет свободного времени. Напишите Андрею в чат или проверьте позже.</p>:
        <>
          <p>Выберите начало встречи в своём часовом поясе · {zone}</p>
          <SlotPicker slots={data.slots} zone={zone} active={selected?.id} disabled={saving}
            pick={slot=>setSelection({slotId:slot.id,method:selection?.method??'meet',zone,requestId:crypto.randomUUID(),version:data.version})}/>
        </>}
      {selection&&!selected&&!problem&&<p role="status">Выбранное время уже недоступно. Выберите другое.</p>}
      {selection&&selected&&<div className="calendar-choice">
        <Summary start={selected.start} zone={zone}/>
        <label>Способ связи
          <select aria-label="Способ связи" disabled={saving} value={selection.method}
            onChange={event=>setSelection({...selection,method:event.target.value as Method,requestId:crypto.randomUUID()})}>
            {Object.entries(methods).map(([id,name])=><option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <button ref={revealConfirmation} type="button" className="button primary" disabled={saving}
          onClick={()=>void book(selection)}>{saving?'Подтверждаем…':'Подтвердить запись'}</button>
      </div>}
    </>}
  </section>;
}
