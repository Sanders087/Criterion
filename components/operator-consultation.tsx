'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { CalendarClock, CalendarCheck, ExternalLink } from 'lucide-react';
import type { ServiceOrder } from '../lib/criterion/packages';
import { appointmentInstant, appointmentWallTime } from '../lib/criterion/appointment-time';
import { ConsultationTime, consultationMethods, missedConsultation, reviewerZone, ReviewerBooking } from './consultation-schedule';

type Props = {
  order:ServiceOrder;
  busy:boolean;
  update:(data:object,notice:string)=>Promise<boolean>;
  refreshOrder:(message?:string)=>void;
};

function MeetingForm({order,busy,update,cancel}:{cancel?:()=>void} & Props) {
  const preferred=order.timezone||'Europe/Moscow';
  const [zone,setZone]=useState(preferred);
  const [wall,setWall]=useState(()=>order.consultationAt ? appointmentWallTime(Date.parse(order.consultationAt),preferred) : '');
  const [error,setError]=useState('');
  const [zones]=useState(()=>[...new Set([preferred,'Europe/Moscow',Intl.DateTimeFormat().resolvedOptions().timeZone,'UTC',
    ...(typeof Intl.supportedValuesOf==='function'?Intl.supportedValuesOf('timeZone'):[])])]);
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    let at:string;
    try {
      at=appointmentInstant(wall,zone);
      if (Date.parse(at)<=Date.now()) throw new RangeError('Выберите будущее время встречи.');
    } catch (cause) {
      setError(cause instanceof RangeError?cause.message:'Проверьте время встречи.');
      return;
    }
    const fields=new FormData(event.currentTarget);
    setError('');
    const saved=await update({action:'offer',at,timezone:zone,url:fields.get('url')},'Время предложено клиенту.');
    if (saved) cancel?.();
  }
  return <form className="opd-meeting-form" onSubmit={submit}>
    <div className="opd-meeting-fields">
      <label>Дата и время встречи<input type="datetime-local" value={wall} onChange={event=>{setWall(event.target.value);setError('');}} required disabled={busy}/></label>
      <label>Часовой пояс<select value={zone} onChange={event=>{setZone(event.target.value);setError('');}} disabled={busy}>
        {zones.map(item=><option key={item}>{item}</option>)}
      </select></label>
    </div>
    <label>Ссылка на встречу<input type="url" name="url" defaultValue={order.meetingUrl||''} pattern="https://.*" placeholder="https://" required disabled={busy}/></label>
    {error&&<p role="alert">{error}</p>}
    <div className="opd-actions"><button type="submit" className="button primary" disabled={busy}>Предложить время</button>
      {cancel&&<button type="button" className="button secondary" onClick={cancel} disabled={busy}>Отмена</button>}</div>
  </form>;
}

export function OperatorConsultation(props:Props) {
  const {order,busy,update}=props;
  const [rescheduling,setRescheduling]=useState(false);
  const [now,setNow]=useState(()=>Date.now());
  const startsAt=order.consultationAt?Date.parse(order.consultationAt):0;
  const endsAt=startsAt+order.snapshot.consultationMinutes*60000;
  useEffect(()=>{
    if (order.consultationStatus!=='scheduled') return;
    const timer=setInterval(()=>setNow(Date.now()),15000);
    return ()=>clearInterval(timer);
  },[order.consultationStatus]);
  const status=order.consultationStatus;
  const missed=missedConsultation(status);
  const display=startsAt&&order.bookingEnabled ? <ConsultationTime start={startsAt} zone={reviewerZone}/> :
    startsAt&&order.timezone ? new Intl.DateTimeFormat('ru-RU',{
    timeZone:order.timezone,dateStyle:'long',timeStyle:'short',
  }).format(startsAt) : '';
  const checking=order.google?.sync==='pending'||order.google?.sync==='conflict';
  const label=order.google?.sync==='conflict'?'Требуется сверка':checking?'Проверяем запись':status==='completed'?'Проведена':status==='scheduled'?'Подтверждена':status==='cancelled'?'Встреча отменена':
    status==='no_show'?'Первая неявка':status==='manual_review'?'Повторная неявка':
    status==='offered'||order.bookingPending?'Ожидает подтверждения':order.bookingEnabled?'Ожидает записи':'Выберите время';
  return <section className="opd-card" aria-label="Консультация">
    <header className="opd-card-heading"><span className="opd-icon"><CalendarClock size={20}/></span>
      <div><h2>Консультация</h2><p>{order.snapshot.consultationMinutes} минут</p></div>
      <span className={'opd-state'+(status==='completed'?' opd-state-done':'')}>{label}</span>
    </header>
    {order.bookingEnabled&&!missed&&!display&&!checking&&<p>{order.bookingPending?'Время зарезервировано. Ждём подтверждения календаря.':
      status==='cancelled'?'Клиент может записаться заново в чате.':'Клиент сам выберет час в чате. Опубликовать время можно в разделе «Мои задачи».'}</p>}
    {display&&<div className="opd-agenda"><CalendarCheck size={18}/><div>
      {checking?<small>Время в заказе</small>:missed&&<small>Пропущенная встреча</small>}<strong>{display}</strong>
      <small>{order.bookingEnabled?'Бангкок · '+reviewerZone:order.timezone}</small>
      {order.bookingEnabled&&order.bookingMethod&&<small>{consultationMethods[order.bookingMethod]}</small>}</div>
      {!missed&&!order.google&&!order.bookingEnabled&&order.meetingUrl&&<a className="text-button" href={order.meetingUrl} target="_blank" rel="noopener noreferrer">Открыть встречу <ExternalLink size={14}/></a>}</div>}
    {order.bookingEnabled&&<ReviewerBooking order={order} busy={busy} refreshOrder={props.refreshOrder}/>}
    {!checking&&!missed&&status!=='completed'&&(!order.bookingEnabled&&(!display||rescheduling) ? <MeetingForm {...props} cancel={display?()=>setRescheduling(false):undefined}/> :
      display&&<div className="opd-actions">{!order.bookingEnabled&&<button className="button secondary" disabled={busy} onClick={()=>setRescheduling(true)}>Предложить другое время</button>}
        {status==='scheduled'&&<button className="button primary" disabled={busy||now<endsAt}
          onClick={()=>void update({action:'complete'},'Консультация отмечена как проведённая.')}>Подтвердить проведение консультации</button>}</div>)}
  </section>;
}
