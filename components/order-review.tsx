'use client';

import {useEffect, useId, useRef, useState} from 'react';
import {CheckCircle2, ChevronDown, FileText, Send} from 'lucide-react';
import {ApiError, asClientError, requestJson} from '../lib/criterion/client-session';
import type {Contract, Section} from '../lib/criterion/domain';
import type {ServiceOrder} from '../lib/criterion/packages';
import {resultAccess} from './order-access';
import {CriterionError} from './criterion-error';
import {awaitingVersion,CustomerDeadline} from './customer-deadline';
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

function ChooseVersion({doc,order,busy,blocked,onSubmit}:Props){
  const access=resultAccess(order);
  const textId = useId();
  const versions = doc.versions.length ? doc.versions.slice().reverse() : [
    {number:1,at:doc.updatedAt,sections:doc.sections,label:'Текущий договор'},
  ];
  const [number,choose] = useState(versions[0].number);
  const [confirmed,confirm] = useState(false);
  const [expanded,expand] = useState(false);
  const requestId = useRef<string|null>(null);
  const selected = versions.find(item=>item.number===number) ?? versions[0];
  const excerpt = access.contract?selected.sections?.find(section=>section.content.trim())?.content:undefined;
  const disabled = busy || !!blocked || (access.contract?!selected.sections?.length:!doc.versions.length);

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
        <select aria-label={access.review?'Версия для проверки':'Версия для Андрея'} value={selected.number} disabled={busy||versions.length===1}
          onChange={event=>select(Number(event.target.value))}>
          {versions.map((item,i)=><option key={item.number} value={item.number}>
            Версия {item.number}{!i&&versions.length>1?' · последняя':''}
          </option>)}
        </select>
        <small>{access.contract&&selected.label&&selected.label+' · '}<DateLabel at={selected.at}/></small>
      </div>
      {access.contract&&<button type="button" className="button secondary" onClick={()=>expand(!expanded)} aria-expanded={expanded} aria-controls={textId}>
        <FileText size={16} aria-hidden="true"/>{expanded?'Скрыть текст версии':'Посмотреть текст версии'}
      </button>}
    </div>
    {access.contract?<div id={textId}>
      {expanded ? <DocumentCopy key={selected.number} copy={{...selected,title:doc.title}}/> :
        <p className="order-review-excerpt">{excerpt}</p>}
    </div>:<p className="order-review-caption">Доступ к исходному тексту закрыт. Выберите сохранённую версию по номеру и дате. Андрей получит её текст для выполнения заказа.</p>}
    <div className="order-review-footer">
      <label>
        <input type="checkbox" checked={confirmed} disabled={disabled} onChange={event=>confirm(event.target.checked)}/>
        <span>Подтверждаю выбор версии {selected.number}. {access.review&&'В пакет входит одна проверка. '}После отправки заменить версию нельзя.</span>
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
  const access=resultAccess(order);
  const panel=useRef<HTMLElement>(null);
  useEffect(()=>{
    if(!panel.current||location.hash!=='#review')return;
    panel.current.focus({preventScroll:true});
    panel.current.scrollIntoView({block:'start',behavior:'instant'});
  },[order.id]);
  if(!review||!(access.review||access.video||access.consultation)||!['video','consultation'].includes(order.snapshot.id))return null;
  const waiting=review.status==='waiting';
  if(waiting&&!awaitingVersion(order))return null;
  const late=review.status==='submitted'&&!order.complete&&review.submittedAt!=null&&review.submittedAt>=review.dueAt;
  return <section id="review" ref={panel} tabIndex={-1} className="order-review ym-hide-content" aria-label={access.review?'Проверка договора':'Версия для Андрея'} data-status={review.status}>
    <header>
      <h3 aria-live="polite">{waiting?(access.review?'Выберите версию для проверки':'Выберите версию для Андрея'):<>
        <CheckCircle2 size={18} aria-hidden="true"/>
        {access.review&&review.status==='issued'?'Договор проверен':access.review&&review.status==='working'?'Андрей проверяет договор':
          review.number?'Версия '+review.number+' отправлена Андрею':'Договор отправлен Андрею'}
      </>}</h3>
    </header>
    <CustomerDeadline order={order} detail/>
    {late&&<p className="customer-handoff-sent" role="status">Версия у Андрея. Вы отправили её после планового срока. Уточните время выполнения в чате заказа.</p>}
    {waiting ? <ChooseVersion key={[doc.revision,access.contract,access.review].join(':')} doc={doc} order={order} busy={busy} blocked={blocked} onSubmit={onSubmit}/> : <>
      <p className="order-review-caption">
        {review.submittedAt&&<>Версия {review.number} · <DateLabel at={review.submittedAt}/>. </>}
        {access.contract&&'Дальнейшие правки в кабинете не меняют отправленный текст.'}
      </p>
      {access.review&&access.contract&&<SubmittedVersion key={order.id+':'+review.number} orderId={order.id} number={review.number}/>}
    </>}
  </section>;
}
