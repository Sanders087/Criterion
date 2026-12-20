'use client';

import {useEffect, useState} from 'react';
import {CalendarClock, Clock3} from 'lucide-react';
import {deadlineState, deadlineWarningMs, type ServiceDeadline} from '../lib/criterion/deadlines';
import type {ServiceOrder,ServiceOrderSummary} from '../lib/criterion/packages';
import './customer-deadline.css';

type DeadlineOrder=ServiceOrder|ServiceOrderSummary;
const dates=new Intl.DateTimeFormat('ru-RU',{
  day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit', timeZoneName:'shortOffset',
});
const labels={review:'Срок проверки',video:'Срок видеоразбора',consultation:'Плановый срок консультации'};

export function activeDeadlines(order:DeadlineOrder){
  if(!order.paid||order.complete||order.paymentStatus==='REFUNDED'||order.access?.pending||
    (order.paymentStatus==='PARTIAL_REFUNDED'&&!order.access))return [];
  return order.deadlines?.filter(d=>!d.done&&order.access?.[d.service]!==false&&Number.isFinite(new Date(d.dueAt).getTime()))??[];
}

function LocalTime({at}:{at:number}){
  return <time dateTime={new Date(at).toISOString()}>{dates.format(at)}</time>;
}

function DeadlineDate({services}:{services:ServiceDeadline[]}){
  // All services share the original deadline, even when the client books a later appointment.
  const {dueAt,service}=services[0];
  const [now,setNow]=useState(Date.now);
  const urgency=deadlineState(dueAt,now);
  useEffect(()=>{
    if(urgency==='overdue')return;
    const next=urgency==='normal'?dueAt-deadlineWarningMs:dueAt;
    const timer=window.setTimeout(()=>setNow(Date.now()),Math.min(2_147_483_647,Math.max(0,next-Date.now())));
    return ()=>window.clearTimeout(timer);
  },[dueAt,urgency,now]);
  return <div className="customer-deadline-date" data-urgency={urgency}>
    <Clock3 size={14} aria-hidden="true"/>
    <span>{services.length===1?labels[service]:'Плановый срок заказа'} · <LocalTime at={dueAt}/>
      {urgency!=='normal'&&<strong>{urgency==='overdue'?'Срок прошёл':'Срок скоро истекает'}</strong>}
    </span>
  </div>;
}

function OfferAction({at}:{at?:string|null}){
  const [now,setNow]=useState(Date.now);
  const offered=Date.parse(at??'');
  useEffect(()=>{
    if(!Number.isFinite(offered)||offered<=now)return;
    const timer=window.setTimeout(()=>setNow(Date.now()),Math.min(2_147_483_647,Math.max(0,offered-Date.now())));
    return ()=>window.clearTimeout(timer);
  },[offered,now]);
  return offered>now?'Проверьте предложенное время в заказе.':'Дождитесь нового предложения времени от Андрея.';
}

function nextAction(order:DeadlineOrder,consultation:boolean){
  if(order.review?.status==='waiting')return 'Отправьте версию договора Андрею. Срок считается с момента оплаты.';
  if(!consultation)return null;
  if(order.bookingPending)return 'Проверяем запись. Дождитесь подтверждения в чате.';
  switch(order.consultationStatus){
    case 'scheduled':return null;
    case 'offered':return <OfferAction key={order.consultationAt} at={order.consultationAt}/>;
    case 'manual_review':return 'Обсудите повторный перенос с Андреем в чате.';
    case 'no_show':return 'Вам доступен один бесплатный перенос. Выберите новое время в чате.';
    default:return order.bookingEnabled?'Проверьте свободное время консультации в чате.':'Дождитесь предложения времени от Андрея.';
  }
}

export function CustomerDeadline({order}:{order:DeadlineOrder}){
  const active=activeDeadlines(order);
  if(!active.length)return null;
  const consultation=active.some(d=>d.service==='consultation');
  const scheduled=consultation&&order.consultationStatus==='scheduled';
  const appointment=scheduled?Date.parse(order.consultationAt||''):NaN;
  const pending=scheduled?active.filter(d=>d.service!=='consultation'):active;
  const action=nextAction(order,consultation);
  return <div className="customer-deadline">
    {pending.length>0&&<DeadlineDate key={pending[0].dueAt} services={pending}/>}
    {scheduled&&<div className="customer-appointment">
      <CalendarClock size={14} aria-hidden="true"/>
      <span>{Number.isFinite(appointment)?<>Встреча · <LocalTime at={appointment}/></>:'Встреча подтверждена'}</span>
    </div>}
    {action&&<div className="customer-deadline-action">{action}</div>}
  </div>;
}
