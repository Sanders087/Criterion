'use client';
import { useId, useState } from 'react';
import { Check, ChevronRight, FileText, FolderOpen, Plus, Search, SearchX } from 'lucide-react';
import { KINDS, type Contract } from '../lib/criterion/domain';
import { packageById, rubles, type ServiceOrderSummary } from '../lib/criterion/packages';
import { activeDeadlines, awaitingVersion, CustomerDeadline } from './customer-deadline';
import {expiredVideoText,useVideoExpired,VideoExpiry} from './video-access';
import '../app/customer-documents.css';

export type DocumentSummary = Pick<Contract,'id'|'title'|'kind'|'stage'|'updatedAt'|'revision'|'selectedPackage'> & {
  billingState:string;
  isTest?:boolean;
  order?:ServiceOrderSummary|null;
};
type Filter='all'|'handoff'|'work'|'review'|'final';
type Selection={query:string;filter:Filter};
const filters:readonly [Filter,string][]=[
  ['all','Все документы'],['handoff','Нужна версия'],['work','В работе'],['review','На проверке'],['final','Готовые'],
];
const stageLabels:Record<Contract['stage'],string>={
  interview:'Интервью',ready:'Готов к черновику',review:'На проверке',final:'Итоговая версия',
};
const consultLabels:Record<string,string>={
  no_show:'Доступен бесплатный перенос',manual_review:'Обсудите встречу с Андреем',
  cancelled:'Встреча отменена, можно выбрать новое время', pending:'Ожидает записи',offered:'Предложено время встречи',scheduled:'Встреча подтверждена',completed:'Консультация проведена',
};
const dates=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',year:'numeric',timeZone:'Europe/Moscow'});

function restoreSelection(documents:DocumentSummary[]):Selection {
  const saved=typeof window!=='undefined' ? window.history.state?.criterionDocList : undefined;
  if (saved&&documents.some(doc=>doc.id===saved.openedId)&&typeof saved.query==='string'&&
      filters.some(([key])=>key===saved.filter)) return {query:saved.query.slice(0,200),filter:saved.filter};
  return {query:'',filter:'all'};
}

function packageFor(doc:DocumentSummary) {
  const selected=packageById(doc.selectedPackage);
  if (doc.order?.paid||doc.billingState==='refunded') return doc.order?.snapshot||selected;
  return selected||doc.order?.snapshot;
}

function needsVersion(doc:DocumentSummary) {
  // A partial refund may close the source text but leave a video or consultation paid.
  return (doc.billingState==='paid'||(doc.billingState==='refunded'&&doc.order?.paymentStatus==='PARTIAL_REFUNDED'))&&
    !!doc.order&&awaitingVersion(doc.order);
}

function documentStage(doc:DocumentSummary) {
  const access=doc.order?.access;
  if(doc.billingState==='refund_pending'||access?.pending)return {stage:'review',label:'Сверка частичного возврата'};
  if(doc.billingState==='refunded'&&!doc.order?.paid)return {stage:'final',label:'История заказа'};
  if(needsVersion(doc))return {stage:'ready',label:'Договор ещё не отправлен'};
  const review=doc.order?.paid?doc.order.review:undefined;
  if(doc.order?.paid&&access&&!access.review){
    if(doc.order.complete)return {stage:'final',label:'Заказ выполнен'};
    if(review&&(access.video||access.consultation))return {stage:'review',label:'Передано Андрею'};
    return {stage:doc.stage,label:stageLabels[doc.stage]};
  }
  switch(review?.status){
    case 'submitted': return {stage:'review',label:'Передано Андрею'};
    case 'working': return {stage:'review',label:review.changesRequested?'Нужны ваши правки':'Андрей проверяет договор'};
    case 'issued': return {stage:'final',label:'Договор проверен'};
    default: return {stage:doc.stage,label:stageLabels[doc.stage]};
  }
}

function VideoSummary({order}:{order:ServiceOrderSummary}){
  const expired=useVideoExpired(order.videoExpiresAt,order.videoExpired);
  if(expired)return <small data-video-expired="true">{expiredVideoText}</small>;
  return <small>Видеоразбор готов · <VideoExpiry until={order.videoExpiresAt}/></small>;
}

function Delivery({doc}:{doc:DocumentSummary}) {
  const order=doc.order;
  const access=order?.access;
  if (doc.billingState==='refund_pending'||access?.pending)
    return <span className="cdoc-refund">Доступ приостановлен до сверки</span>;
  if (doc.billingState==='refunded'&&!order?.paid) return <span className="cdoc-refund">Возврат оплаты</span>;
  const partial=order?.paymentStatus==='PARTIAL_REFUNDED';
  const paidLabel=doc.isTest?'Тестовая оплата подтверждена':partial?'Частичный возврат':'Оплачено';
  if (!order?.paid) {
    if (doc.billingState==='paid') return <span className="cdoc-paid"><Check size={13} aria-hidden="true"/>{paidLabel}</span>;
    if (doc.isTest) return <span className="cdoc-pending">Тестовая оплата не подтверждена</span>;
    return doc.billingState==='unpaid'&&(doc.selectedPackage||doc.stage==='review')
      ? <span className="cdoc-pending">Ожидает оплаты</span> : null;
  }
  const handedOff=!access||access.review||access.video||access.consultation;
  const active=activeDeadlines(order);
  const video=access?.video!==false&&(order.videoReady||order.videoExpired);
  const results=[
    access&&!access.contract?'Доступ к исходному договору закрыт':'',
    !active.length&&needsVersion(doc)?'Выбрать версию для Андрея':'',
    handedOff&&order.review?.number?(access?.review===false?'Андрею отправлена версия ':'На проверку отправлена версия ')+order.review.number:'',
    order.signatureReady&&access?.review!==false?'Подписанный PDF готов':'',
    order.consultationStatus&&access?.consultation!==false&&!active.some(d=>d.service==='consultation')?
      order.google?.sync==='pending'?'Проверяем запись':order.google?.sync==='conflict'?'Время уточняется':consultLabels[order.consultationStatus]||'':'',
  ].filter(Boolean);
  return <div className="cdoc-delivery"><span className="cdoc-paid"><Check size={13} aria-hidden="true"/>{paidLabel}</span>
    <CustomerDeadline order={order}/>
    {video&&<VideoSummary order={order}/>}
    {results.length ? results.map(label=><small key={label}>{label}</small>) :
      !video&&!active.length&&!order.complete&&<small>Материалы готовятся</small>}
  </div>;
}

export default function CustomerDocuments({documents,onCreate}:{documents:DocumentSummary[];onCreate:()=>void}) {
  const [{query,filter},setSelection]=useState<Selection>(()=>restoreSelection(documents));
  const prefix=useId();
  const normalized=query.trim().toLocaleLowerCase('ru-RU');
  const pending=documents.filter(needsVersion);
  const source=filter==='handoff'
    ? pending.sort((a,b)=>(a.order?.review?.dueAt??Infinity)-(b.order?.review?.dueAt??Infinity))
    : documents;
  const matched=source.filter(doc=>{
    const {stage}=documentStage(doc);
    if (filter==='work' && stage!=='interview' && stage!=='ready') return false;
    if ((filter==='review'||filter==='final') && stage!==filter) return false;
    const kind=KINDS.find(item=>item.id===doc.kind);
    const searchable=[doc.title,kind?.name,packageFor(doc)?.name];
    return !normalized||searchable.some(value=>value?.toLocaleLowerCase('ru-RU').includes(normalized));
  });
  const constrained=Boolean(query)||filter!=='all';
  function remember(openedId:string) {
    // Limit a potentially private search to the browser history entry that opened this document.
    try { window.history.replaceState({...window.history.state,criterionDocList:{openedId,query,filter}},''); }
    catch { /* Navigation still works when the browser restricts history state. */ }
  }
  return <section className="page customer-documents" aria-label="Договоры в личном кабинете">
    <header className="cdoc-heading"><h1>Мои документы</h1>
      <button type="button" data-guide="new-contract" className="button primary" onClick={onCreate}><Plus size={17} aria-hidden="true"/>Создать договор</button>
    </header>
    <div className="cdoc-tools">
      <div className="cdoc-filters" role="group" aria-label="Этап договора">{filters.map(([key,label])=>
        key==='handoff'&&!pending.length&&filter!=='handoff'?null:
        <button key={key} type="button" data-filter={key} aria-pressed={filter===key} onClick={()=>setSelection({query,filter:key})}>
          {label}{key==='handoff'&&<span className="cdoc-count">{pending.length}</span>}
        </button>)}</div>
      <label className="cdoc-search"><Search size={16} aria-hidden="true"/><input type="search" aria-label="Поиск документов"
        placeholder="Найти договор" maxLength={200} value={query} onChange={event=>setSelection({query:event.target.value,filter})}/></label>
    </div>
    {documents.length>=200&&<p className="cdoc-limit">Поиск и фильтры охватывают 200 последних обновлённых договоров, а также более ранние заказы в работе или с доступным видеоразбором.</p>}
    {constrained&&<div className="cdoc-matches"><span role="status">Найдено документов: {matched.length}</span>
      <button type="button" className="text-button" onClick={()=>setSelection({query:'',filter:'all'})}>Сбросить фильтры</button></div>}
    {matched.length ? <div className="cdoc-list">
      <div className="cdoc-labels" aria-hidden="true"><span>Договор</span><span>Этап и результаты</span><span>Обновлён</span><span/></div>
      {matched.map((doc,index)=>{
        const titleId=prefix+'-'+index;
        const pack=packageFor(doc);
        const {stage,label}=documentStage(doc);
        const kind=KINDS.find(item=>item.id===doc.kind);
        const waiting=needsVersion(doc);
        return <a key={doc.id} href={'/?document='+encodeURIComponent(doc.id)+(waiting||doc.order?.review?.changesRequested?'#review':'')} data-handoff={waiting?'waiting':undefined} referrerPolicy="same-origin" className="cdoc-row" aria-labelledby={titleId} aria-describedby={titleId+'-status'}
          onClick={()=>remember(doc.id)}>
          <div className="cdoc-name"><span className="cdoc-icon"><FileText size={19} aria-hidden="true"/></span><div>
            <strong id={titleId}>{doc.title}</strong>
            <small>{doc.isTest?'Тестовый заказ · ':''}{pack ? pack.name+(doc.isTest?' · без списания':' · '+rubles(pack.amount)) : kind?.name}</small>
          </div></div>
          <div className="cdoc-status" id={titleId+'-status'}><span className="cdoc-stage" data-stage={stage}>{label}</span><Delivery doc={doc}/>{!!doc.order?.unread&&<span className="chat-unread">Новых сообщений · {doc.order.unread}</span>}</div>
          <time className="cdoc-date" dateTime={doc.updatedAt}>{dates.format(new Date(doc.updatedAt))}</time>
          <ChevronRight className="cdoc-arrow" size={17} aria-hidden="true"/>
        </a>;
      })}
    </div> : <div className="cdoc-empty">
      {constrained?<SearchX size={29} aria-hidden="true"/>:<FolderOpen size={29} aria-hidden="true"/>}
      <h2>{filter==='handoff'&&!pending.length?'Нет заказов, в которых нужно выбрать версию':constrained?'Договоры не найдены':'У вас пока нет договоров'}</h2>
      <p>{constrained?'Измените запрос или выберите другой этап.':'Создайте первый договор, чтобы начать работу.'}</p>
    </div>}
  </section>;
}
