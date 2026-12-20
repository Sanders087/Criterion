'use client';

import {useEffect, useId, useRef, useState} from 'react';
import {CheckCircle2, ChevronDown, Clock3, FileText, Send} from 'lucide-react';
import {ApiError, asClientError, requestJson} from '../lib/criterion/client-session';
import type {Contract, Section} from '../lib/criterion/domain';
import type {ServiceOrder} from '../lib/criterion/packages';
import {CriterionError} from './criterion-error';
import './order-review.css';

type Review = NonNullable<ServiceOrder['review']>;
type Copy = {title:string;number:number;at:string;sections:Pick<Section,'title'|'content'>[]};
type Props = {
  doc:Contract;
  order:ServiceOrder;
  busy:boolean;
  blocked?:string;
  onSubmit:(number:number,requestId:string)=>Promise<void>;
};

const dateFormat = new Intl.DateTimeFormat('ru-RU',{
  day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit', timeZoneName:'short',
});

function DateLabel({at}:{at:number|string}){
  const date = new Date(at);
  return Number.isFinite(date.getTime()) ? <time dateTime={date.toISOString()}>{dateFormat.format(date)}</time> : null;
}

function DocumentCopy({copy,sent=false}:{copy:Copy;sent?:boolean}){
  return <article className="order-review-paper" aria-label={sent?'Отправленная версия':'Текст выбранной версии'} tabIndex={0}>
    <span>Версия {copy.number} · <DateLabel at={copy.at}/></span>
    <h4>{copy.title}</h4>
    {copy.sections.map((section,i)=><section key={i}>
      <h5>{section.title}</h5>
      <p>{section.content}</p>
    </section>)}
  </article>;
}

function ChooseVersion({doc,busy,blocked,onSubmit}:Pick<Props,'doc'|'busy'|'blocked'|'onSubmit'>){
  const textId = useId();
  const versions = doc.versions.length ? doc.versions.slice().reverse() : [
    {number:1,at:doc.updatedAt,sections:doc.sections,label:'Текущий договор'},
  ];
  const [number,choose] = useState(versions[0].number);
  const [confirmed,confirm] = useState(false);
  const [expanded,expand] = useState(false);
  const requestId = useRef<string|null>(null);
  const selected = versions.find(item=>item.number===number) ?? versions[0];
  const excerpt = selected.sections.find(section=>section.content.trim())?.content;
  const disabled = busy || !!blocked || selected.sections.length===0;

  function select(next:number){
    choose(next);
    confirm(false);
    requestId.current=null;
  }
  function send(){
    if(disabled || !confirmed) return;
    // Reuse the same key if the server saved this selection but the response was lost.
    requestId.current ??= crypto.randomUUID();
    void onSubmit(selected.number,requestId.current);
  }
  return <>
    <div className="order-review-options">
      <div>
        <select aria-label="Версия для проверки" value={selected.number} disabled={busy||versions.length===1}
          onChange={event=>select(Number(event.target.value))}>
          {versions.map((item,i)=><option key={item.number} value={item.number}>
            Версия {item.number}{!i&&versions.length>1?' · последняя':''}
          </option>)}
        </select>
        <small>{selected.label} · <DateLabel at={selected.at}/></small>
      </div>
      <button type="button" className="button secondary" onClick={()=>expand(!expanded)} aria-expanded={expanded} aria-controls={textId}>
        <FileText size={16} aria-hidden="true"/>{expanded?'Скрыть текст версии':'Посмотреть текст версии'}
      </button>
    </div>
    <div id={textId}>
      {expanded ? <DocumentCopy key={selected.number} copy={{...selected,title:doc.title}}/> :
        <p className="order-review-excerpt">{excerpt}</p>}
    </div>
    <div className="order-review-footer">
      <label>
        <input type="checkbox" checked={confirmed} disabled={disabled} onChange={event=>confirm(event.target.checked)}/>
        <span>Подтверждаю выбор версии {selected.number}. В пакет входит одна проверка. После отправки заменить версию нельзя.</span>
      </label>
      <button type="button" className="button primary" disabled={disabled||!confirmed} onClick={send}>
        <Send size={16} aria-hidden="true"/>Отправить Андрею
      </button>
    </div>
    {blocked&&<p role="status" className="order-review-warning">{blocked}</p>}
  </>;
}

function SubmittedVersion({orderId,number}:{orderId:string;number?:number}){
  const [open,setOpen]=useState(false);
  const [copy,setCopy]=useState<Copy|null>(null);
  const [error,setError]=useState<ApiError|null>(null);
  const textId=useId();
  useEffect(()=>{
    if(!open)return;
    const request=new AbortController();
    void requestJson<{review:Review;snapshot?:Copy}>(
      '/api/service-orders/'+encodeURIComponent(orderId)+'/review',
      {signal:request.signal,cache:'no-store'},'open'
    ).then(({snapshot})=>{
      if(request.signal.aborted)return;
      if(!snapshot||snapshot.number!==number||!Array.isArray(snapshot.sections)||!snapshot.sections.length)
        throw new ApiError(409,'Не удалось получить отправленную версию. Обновите статус заказа.');
      setCopy(snapshot);
    }).catch(cause=>{if(!request.signal.aborted)setError(asClientError(cause,'open'))});
    return ()=>request.abort();
  },[open,orderId,number]);
  function toggle(){
    setOpen(!open);
    setError(null);
    setCopy(null);
  }
  return <>
    <button type="button" className="button secondary" aria-expanded={open} aria-controls={textId} onClick={toggle}>
      {open?'Закрыть отправленную версию':'Открыть отправленную версию'}<ChevronDown size={16} aria-hidden="true"/>
    </button>
    <div id={textId}>{open&&(
      error ? <CriterionError error={error}/> : copy ? <DocumentCopy copy={copy} sent/> :
      <p role="status">Загружаем отправленную версию…</p>
    )}</div>
  </>;
}

export function OrderReview({doc,order,busy,blocked,onSubmit}:Props){
  const review=order.review;
  if(!order.paid||!review||!['video','consultation'].includes(order.snapshot.id))return null;
  const waiting=review.status==='waiting';
  return <section className="order-review ym-hide-content" aria-label="Проверка договора" data-status={review.status}>
    <header>
      <h3 aria-live="polite">{waiting?'Выберите версию для проверки':<>
        <CheckCircle2 size={18} aria-hidden="true"/>
        {review.status==='issued'?'Договор проверен':review.status==='working'?'Андрей проверяет договор':
          review.number?'Версия '+review.number+' отправлена Андрею':'Договор отправлен Андрею'}
      </>}</h3>
      {review.status!=='issued'&&<small><Clock3 size={15} aria-hidden="true"/>Срок проверки — <DateLabel at={review.dueAt}/></small>}
    </header>
    {waiting ? <ChooseVersion key={doc.revision} doc={doc} busy={busy} blocked={blocked} onSubmit={onSubmit}/> : <>
      <p className="order-review-caption">
        {review.submittedAt&&<>Версия {review.number} · <DateLabel at={review.submittedAt}/>. </>}
        Дальнейшие правки в кабинете не меняют отправленный текст.
      </p>
      <SubmittedVersion key={order.id+':'+review.number} orderId={order.id} number={review.number}/>
    </>}
  </section>;
}
