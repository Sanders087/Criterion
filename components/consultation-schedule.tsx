'use client';

import {useCallback, useEffect, useRef, useState} from 'react';
import {CalendarDays, CheckCircle2, ChevronDown, RefreshCw} from 'lucide-react';
import {appointmentInstant, appointmentWallTime} from '../lib/criterion/appointment-time';
import {asClientError, requestJson, type ApiError} from '../lib/criterion/client-session';
import type {BookingMethod as Method, ServiceOrder} from '../lib/criterion/packages';
import {CriterionError} from './criterion-error';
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
type Schedule = {slots:(Slot & {state:keyof typeof states})[]; now:number};
type Choice = {slotId:string; method:Method; zone:string; requestId:string};
type Booking = {start:number; method:Method; zone:string} & (
  {status:'scheduled'|'completed'} | {status:'pending'; slotId:string; requestId:string}
);
type Availability = {slots:Slot[]; now:number; booking:Booking|null};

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
function useCalendar<T>(url:string) {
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
      setProblem(current=>clearError || current?.operation==='open' ? null : current);
    } catch (cause) {
      if (controller.signal.aborted) return;
      const error = asClientError(cause,'open');
      if ([401,403,404].includes(error.status)) setData(null);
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
    return ()=>{
      clearTimeout(initial);
      clearInterval(timer);
      document.removeEventListener('visibilitychange',poll);
      read.current?.abort();
      read.current=null;
      write.current?.abort();
      write.current=null;
    };
  },[refresh]);

  async function save<R extends T = T>(body:object, method:'POST'|'DELETE'='POST') {
    if (write.current) return;
    read.current?.abort();
    read.current=null;
    const controller = new AbortController();
    write.current=controller;
    setSaving(true);
    setProblem(null);
    try {
      const result = await requestJson<R>(url,{
        method,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]),
        headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      },'save');
      if (controller.signal.aborted) return;
      setData(result);
      return result;
    } catch (cause) {
      if (controller.signal.aborted) return;
      const error = asClientError(cause,'save');
      if ([401,403,404].includes(error.status)) setData(null);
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

function Publication() {
  const {data,problem,saving,save,refresh} = useCalendar<Schedule>('/api/admin/schedule');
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
    const updated=await save({start:at,requestId});
    if (updated) {
      setWall('');
      setNotice('Время опубликовано. '+dateTime(at,bangkok)+' по Бангкоку.');
    }
  }
  async function remove(slot:Slot) {
    setNotice('');
    if (await save({id:slot.id},'DELETE')) setNotice('Время снято с публикации.');
  }
  return <div className="calendar-content">
    <div className="calendar-row">
      <p className="calendar-hint">Бангкок (UTC+7) · на 4 часа впереди Москвы. Учебный календарь.</p>
      <Refresh disabled={saving} refresh={refresh}/>
    </div>
    <p className="calendar-hint">Публикуйте по одному часу на ближайшие 14 дней. До начала должно оставаться хотя бы 24 часа, между встречами — 30 минут.</p>
    {!data&&!problem&&<p role="status">Загружаем расписание…</p>}
    {data&&<form className="calendar-form" onSubmit={event=>{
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
    {start!==null&&<p className="calendar-hint"><LocalTime start={start} zone="Europe/Moscow"/> по Москве</p>}
    <CriterionError error={problem}/>
    {notice&&<p className="calendar-success" role="status">{notice}</p>}
    {data&&data.slots.length===0&&<p className="calendar-empty">Опубликованных часов пока нет.</p>}
    {!!data?.slots.length&&<ul className="calendar-published" aria-label="Опубликованное время">
      {data.slots.map(slot=><li key={slot.id} data-slot-at={new Date(slot.start).toISOString()} data-state={slot.state}>
        <LocalTime start={slot.start} zone={bangkok}/>
        <span>{states[slot.state]}</span>
        {(slot.state==='free'||slot.state==='busy')&&<button type="button"
          disabled={saving} onClick={()=>void remove(slot)}
          aria-label={'Снять с публикации '+dateTime(slot.start,bangkok)}>Снять с публикации</button>}
      </li>)}
    </ul>}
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

export function ConsultationBooking({order,onBooked}:{order:ServiceOrder;onBooked:(order:ServiceOrder)=>void}) {
  const url='/api/service-orders/'+encodeURIComponent(order.id)+'/booking';
  const {data,problem,saving,save,refresh}=useCalendar<Availability>(url);
  const [selection,setSelection]=useState<Choice|null>(null);
  const booked=data?.booking;
  const zone=Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const selected=data?.slots.find(slot=>slot.id===selection?.slotId);
  async function book({slotId,method,requestId,zone}:Choice) {
    const result=await save<Availability & {order:ServiceOrder}>({slotId,method,zone,requestId});
    if (result) onBooked(result.order);
  }

  return <section className="consultation-booking" aria-label="Запись на консультацию">
    <div className="calendar-row">
      <h3><CalendarDays size={18} aria-hidden="true"/>Консультация · 60 минут</h3>
      <Refresh disabled={saving} refresh={refresh}/>
    </div>
    <p className="calendar-hint">Учебный календарь. Настоящая встреча и ссылка для звонка не создаются.</p>
    {!data&&!problem&&<p role="status">Загружаем расписание…</p>}
    <CriterionError error={problem}/>
    {booked?<div className="calendar-confirmed" role="status">
      <strong>{booked.status==='pending'?'Проверяем запись':
        booked.status==='completed'?'Консультация проведена':
        <><CheckCircle2 size={18} aria-hidden="true"/>Вы записаны на консультацию</>}</strong>
      <Summary start={booked.start} zone={zone}/>
      <p>{methods[booked.method]}</p>
      {booked.status==='pending'&&<>
        <p className="calendar-hint">Время зарезервировано. Проверьте подтверждение ещё раз.</p>
        <button type="button" className="button secondary" disabled={saving}
          onClick={()=>void book(booked)}>Проверить запись</button>
      </>}
    </div>:data&&<>
      {data.slots.length===0?
        <p className="calendar-empty" role="status">Пока нет свободного времени. Напишите Андрею в чат или проверьте позже.</p>:
        <>
          <p>Выберите начало встречи в своём часовом поясе · {zone}</p>
          <SlotPicker slots={data.slots} zone={zone} active={selected?.id} disabled={saving}
            pick={slot=>setSelection({slotId:slot.id,method:selection?.method??'meet',zone,requestId:crypto.randomUUID()})}/>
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
        <button type="button" className="button primary" disabled={saving}
          onClick={()=>void book(selection)}>{saving?'Подтверждаем…':'Подтвердить запись'}</button>
      </div>}
    </>}
  </section>;
}
