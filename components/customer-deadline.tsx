'use client';

import {useEffect, useState} from 'react';
import {ArrowRight, CalendarClock, Clock3} from 'lucide-react';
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

export function awaitingVersion(order:DeadlineOrder){
  const access=order.access;
  return order.paid&&!order.complete&&order.review?.status==='waiting'&&order.paymentStatus!=='REFUNDED'&&
    !!access&&!access.pending&&(access.review||access.video||access.consultation);
}

function LocalTime({at}:{at:number}){
  return <time dateTime={new Date(at).toISOString()}>{dates.format(at)}</time>;
}

function DeadlineDate({services,waiting,detail}:{services:ServiceDeadline[];waiting:boolean;detail:boolean}){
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
  return <><div className="customer-deadline-date" data-urgency={urgency}>
    <Clock3 size={14} aria-hidden="true"/>
    <span>{services.length===1?labels[service]:'Плановый срок заказа'} · <LocalTime at={dueAt}/>
      {urgency!=='normal'&&<strong>{urgency==='overdue'?'Срок прошёл':'Срок скоро истекает'}</strong>}
    </span>
  </div>
    {waiting&&<div className="customer-handoff" data-urgency={urgency}>
      {detail ? <>
        {urgency==='overdue'?
          'Оплата сохранена. Вы всё ещё можете отправить версию без повторной оплаты. Плановый срок не переносится.':
          'Выберите версию и подтвердите отправку. Срок считается с момента оплаты и не переносится.'}
        {' '}До отправки Андрей не видит текст договора.
      </> : <>
        {urgency==='overdue'&&<span>Повторная оплата не нужна.</span>}
        <span className="customer-handoff-link">Выбрать версию <ArrowRight size={14} aria-hidden="true"/></span>
      </>}
    </div>}
  </>;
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
  if(order.review?.status==='waiting')return null;
  if(!consultation)return null;
  if(order.google?.sync==='conflict')return 'Время уточняется. Дождитесь сообщения Андрея в чате.';
  if(order.bookingPending||order.google?.sync==='pending')return 'Проверяем запись. Дождитесь подтверждения в чате.';
  switch(order.consultationStatus){
    case 'scheduled':return null;
    case 'offered':return <OfferAction key={order.consultationAt} at={order.consultationAt}/>;
    case 'manual_review':return 'Обсудите повторный перенос с Андреем в чате.';
    case 'no_show':return 'Вам доступен один бесплатный перенос. Выберите новое время в чате.';
    default:return order.bookingEnabled?'Проверьте свободное время консультации в чате.':'Дождитесь предложения времени от Андрея.';
  }
}

export function CustomerDeadline({order,detail=false}:{order:DeadlineOrder;detail?:boolean}){
  const active=activeDeadlines(order);
  if(!active.length)return null;
  const consultation=active.some(d=>d.service==='consultation');
  const scheduled=consultation&&order.consultationStatus==='scheduled'&&(!order.google||order.google.sync==='synced');
  const appointment=scheduled?Date.parse(order.consultationAt||''):NaN;
  const pending=scheduled?active.filter(d=>d.service!=='consultation'):active;
  const action=nextAction(order,consultation);
  return <div className="customer-deadline">
    {pending.length>0&&<DeadlineDate key={pending[0].dueAt} services={pending} waiting={awaitingVersion(order)} detail={detail}/>}
    {scheduled&&<div className="customer-appointment">
      <CalendarClock size={14} aria-hidden="true"/>
      <span>{Number.isFinite(appointment)?<>Встреча · <LocalTime at={appointment}/></>:'Встреча подтверждена'}</span>
    </div>}
    {action&&<div className="customer-deadline-action">{action}</div>}
  </div>;
}
