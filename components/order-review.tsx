'use client';

import {useEffect, useId, useRef, useState} from 'react';
import {CheckCircle2, ChevronDown, FileText, Send} from 'lucide-react';
import {ApiError, asClientError, requestJson} from '../lib/criterion/client-session';
import type {ReviewDetails,ReviewSnapshot} from '../lib/criterion/order-review';
import {sameReviewText} from '../lib/criterion/review-diff';
import {Comparison,ReviewHistory,type ReviewRecord} from './review-changes';
import type {Contract, Section} from '../lib/criterion/domain';
import type {ServiceOrder} from '../lib/criterion/packages';
import {resultAccess} from './order-access';
import {CriterionError} from './criterion-error';
import {awaitingVersion,CustomerDeadline} from './customer-deadline';
import './order-review.css';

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

function ChooseVersion({doc,order,busy,blocked,onSubmit,previous}:Props&{previous?:ReviewSnapshot}){
  const correction=!!order.review?.changesRequested;
  const access=resultAccess(order);
  const textId = useId();
  const versions = doc.versions.length ? doc.versions.slice().reverse() : [
    {number:1,at:doc.updatedAt,sections:doc.sections,label:'Текущий договор'},
  ];
  const choices=previous?versions.filter(v=>v.number!==previous.number&&(!correction||v.number>previous.number)):versions;
  const [number,choose] = useState(choices[0]?.number);
  const [confirmed,confirm] = useState(false);
  const [expanded,expand] = useState(false);
  const requestId = useRef<string|null>(null);
  const selected = choices.find(item=>item.number===number) ?? choices[0];
  if(!selected)return <p className="order-review-caption">Сохраните изменения в договоре ниже, чтобы отправить новую версию.</p>;
  const unchanged=correction&&!!previous&&sameReviewText(previous,{title:doc.title,sections:selected.sections});
  const excerpt = access.contract?selected.sections?.find(section=>section.content.trim())?.content:undefined;
  const disabled = busy || unchanged || !!blocked || (access.contract?!selected.sections?.length:!doc.versions.length);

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
        <select aria-label={access.review?'Версия для проверки':'Версия для Андрея'} value={selected.number} disabled={busy||choices.length===1}
          onChange={event=>select(Number(event.target.value))}>
          {choices.map(item=><option key={item.number} value={item.number}>
            Версия {item.number}{item.number===versions[0].number&&versions.length>1?' · последняя':''}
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
    {previous&&<Comparison previous={previous} current={{title:doc.title,sections:selected.sections}}
      label={'Изменения с версии '+previous.number+' до '+selected.number}/>}
    {unchanged&&<p role="status" className="order-review-warning">Внесите исправления в текст или выберите другую версию. Изменения пробелов не учитываются.</p>}
    <div className="order-review-footer">
      <label>
        <input type="checkbox" checked={confirmed} disabled={disabled} onChange={event=>confirm(event.target.checked)}/>
        <span>Подтверждаю выбор версии {selected.number}. {previous?
          'Это та же проверка. Срок и стоимость не изменятся.':
          access.review&&'В пакет входит одна проверка. После её начала новую версию можно отправить по просьбе Андрея.'}</span>
      </label>
      <button type="button" className="button primary" disabled={disabled||!confirmed} onClick={send}>
        <Send size={16} aria-hidden="true"/>{correction?'Отправить исправленную версию':previous?'Подтвердить замену':'Отправить Андрею'}
      </button>
    </div>
    {blocked&&<p role="status" className="order-review-warning">{blocked}</p>}
  </>;
}

function SubmittedVersion(props:Props){
  const {order,doc,busy}=props;
  const review=order.review!;
  const correction=!!review.changesRequested;
  const canReplace=review.status==='submitted'&&!order.issueNumber&&!order.signatureReady;
  const [replace,setReplace]=useState(false);
  const [open,setOpen]=useState(false);
  const [copy,setCopy]=useState<ReviewRecord|null>(null);
  const [error,setError]=useState<ApiError|null>(null);
  const [retry,setRetry]=useState(0);
  const textId=useId();
  const load=open||replace||correction;
  useEffect(()=>{
    if(!load)return;
    const request=new AbortController();
    void requestJson<ReviewDetails>(
      '/api/service-orders/'+encodeURIComponent(order.id)+'/review',
      {signal:request.signal,cache:'no-store'},'open'
    ).then(data=>{
      if(request.signal.aborted)return;
      const snapshot=data.snapshot;
      if(!snapshot||snapshot.number!==review.number||data.review.handoff!==review.handoff||
        !!data.review.changesRequested!==correction||!snapshot.sections?.length)
        throw new ApiError(409,'Данные проверки изменились. Обновите статус заказа.');
      setCopy({...data,snapshot});
    }).catch(cause=>{if(!request.signal.aborted)setError(asClientError(cause,'open'))});
    return ()=>request.abort();
  },[load,order.id,review.number,review.handoff,correction,retry]);
  const showPicker=correction||(canReplace&&replace);
  return <>
    {correction&&<>
      {copy?.reason&&<p className="version-reason"><strong>Комментарий Андрея</strong>{copy.reason}</p>}
      <p>Сохраните правки и отправьте новую версию. Стоимость и срок заказа останутся прежними.</p>
    </>}
    {canReplace&&<p>Пока Андрей не начал проверку, можно заменить отправленную версию.</p>}
    <div className="version-actions">
      {(canReplace||correction)&&<a href="#review-document" className="text-button">К тексту договора</a>}
      {canReplace&&<button type="button" className="button secondary" disabled={busy} aria-expanded={replace}
        onClick={()=>setReplace(!replace)}>{replace?'Отменить замену':'Заменить версию'}</button>}
      <button type="button" className="button secondary" aria-expanded={open} aria-controls={textId} onClick={()=>setOpen(!open)}>
        {open?'Закрыть отправленную версию':'Открыть отправленную версию'}<ChevronDown size={16} aria-hidden="true"/>
      </button>
    </div>
    {load&&error&&<>
      <CriterionError error={error}/>
      <button type="button" className="text-button" onClick={()=>{setError(null);setRetry(n=>n+1)}}>Повторить загрузку</button>
    </>}
    {load&&!copy&&!error&&<p role="status">Загружаем отправленную версию…</p>}
    <div id={textId}>{open&&copy&&<>
      <DocumentCopy copy={copy.snapshot} sent/>
      <ReviewHistory data={copy} endpoint={'/api/service-orders/'+encodeURIComponent(order.id)}/>
    </>}</div>
    {showPicker&&copy&&!error&&<ChooseVersion key={doc.revision} {...props} previous={copy.snapshot}/>}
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
  return <section id="review" ref={panel} tabIndex={-1} className="order-review ym-hide-content" aria-label={access.review?'Проверка договора':'Версия для Андрея'} data-status={review.changesRequested?'rework':review.status}>
    <header>
      <h3 aria-live="polite">{waiting?(access.review?'Выберите версию для проверки':'Выберите версию для Андрея'):<>
        <CheckCircle2 size={18} aria-hidden="true"/>
        {access.review&&access.contract&&review.changesRequested?'Андрей просит доработать договор':access.review&&review.status==='issued'?'Договор проверен':access.review&&review.status==='working'?'Андрей проверяет договор':
          review.number?'Версия '+review.number+' отправлена Андрею':'Договор отправлен Андрею'}
      </>}</h3>
    </header>
    <CustomerDeadline order={order} detail/>
    {late&&<p className="customer-handoff-sent" role="status">Версия у Андрея. Вы отправили её после планового срока. Уточните время выполнения в чате заказа.</p>}
    {waiting ? <ChooseVersion key={[doc.revision,access.contract,access.review].join(':')} doc={doc} order={order} busy={busy} blocked={blocked} onSubmit={onSubmit}/> : <>
      <p className="order-review-caption">
        {review.submittedAt&&<>Версия {review.number} · <DateLabel at={review.submittedAt}/>. </>}
        {access.contract&&!review.changesRequested&&'Дальнейшие правки в кабинете не меняют отправленный текст.'}
      </p>
      {access.review&&access.contract&&<SubmittedVersion key={[order.id,review.handoff,review.status,review.changesRequested].join(':')} doc={doc} order={order} busy={busy} blocked={blocked} onSubmit={onSubmit}/>}
    </>}
  </section>;
}
