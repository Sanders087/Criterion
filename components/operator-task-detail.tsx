'use client';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, Download, FileText, History, Mail, ReceiptText } from 'lucide-react';
import { ApiError, asClientError, requestJson } from '../lib/criterion/client-session';
import type { TaskDetail } from '../lib/criterion/admin-tasks';
import { deadlineState, type ServiceDeadline } from '../lib/criterion/deadlines';
import {PriorDraft,ReviewHistory,type ReviewRecord} from './review-changes';
import type { ReviewDetails } from '../lib/criterion/order-review';
import { rubles,type ServiceOrder } from '../lib/criterion/packages';
import {accessKey,resultAccess} from './order-access';
import { AdminConfirmation } from './admin-confirmation';
import { CriterionError } from './criterion-error';
import { OperatorConsultation } from './operator-consultation';
import { OrderChat } from './order-chat';
import { OrderVideoUpload } from './order-video-upload';
import { ReviewerEditor } from './reviewer-editor';
import { ReviewResults, hasReviewResults } from './review-results';
import '../app/operator-detail.css';

const dateFormat = new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium',timeStyle:'short',timeZone:'Europe/Moscow'});
const events:Record<string,string> = {
  refund_review:'Права приостановлены до сверки',refund_allocated:'Права обновлены после сверки',refund:'Оплата возвращена',
  handoff_reminder:'Напоминание о выборе версии поставлено в очередь',
  review_replaced:'Клиент заменил версию до начала проверки',
  review_changes_requested:'Андрей запросил доработку',review_resubmitted:'Клиент отправил исправленную версию',
  review_submitted:'Клиент передал договор на проверку', review_started:'Договор взят в работу',review_confirmed:'Выдача подтверждена',
  issue:'Выдан комплект документов', correction:'Начато исправление',
  signature:'Выдан подписанный PDF', video:'Выдано видео', offer:'Предложено время встречи',
  signature_recorded:'Подтверждена прежняя выдача PDF',video_recorded:'Подтверждена прежняя выдача видео',
  booking_pending:'Время зарезервировано, ожидается подтверждение календаря', booked:'Клиент записался на консультацию',
  rescheduled:'Время консультации изменено', cancelled:'Встреча отменена',
  no_show:'Первая неявка клиента', manual_review:'Повторная неявка. Нужно обсудить решение с клиентом',
  accept:'Клиент подтвердил время', complete:'Консультация проведена',
};
type Props = {id:string; refresh:number; close:()=>void; changed:()=>void};
type Result = {data?:TaskDetail; error?:ApiError; key:string};

// Use the last server timestamp as the origin so a wrong device clock cannot
// make an order appear late. One timer drives the whole list or detail panel.
export function useDeadlineClock(asOf?:number) {
  const [tick,setTick]=useState<{origin:number;time:number}>();
  useEffect(()=>{
    if(asOf===undefined)return;
    const origin=asOf;
    const start=performance.now();
    function update(){
      if(!document.hidden)setTick({origin,time:origin+performance.now()-start});
    }
    const timer=window.setInterval(update,15000);
    document.addEventListener('visibilitychange',update);
    return ()=>{
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',update);
    };
  },[asOf]);
  return tick&&tick.origin===asOf?tick.time:asOf??0;
}

function duration(minutes:number){
  const hours=Math.floor(minutes/60);
  return [hours?hours+' ч':'',minutes%60?minutes%60+' мин':''].filter(Boolean).join(' ');
}

export function ReviewDeadline({dueAt,asOf,done=false}:{dueAt:number;asOf:number;done?:boolean}) {
  const state=done?'done':deadlineState(dueAt,asOf);
  const minutes=(dueAt-asOf)/60000;
  const label=done?'Исполнено':state==='overdue'
    ? -minutes<1?'Срок истёк':'Просрочено на '+duration(Math.floor(-minutes))
    : (state==='soon'?'Срок близко · ':'')+'Осталось '+duration(Math.ceil(minutes));
  return <div className="opd-deadline" data-urgency={state}>
    <time dateTime={new Date(dueAt).toISOString()}>До {dateFormat.format(dueAt)} МСК</time>
    <span>{label}</span>
  </div>;
}

const serviceNames:Record<ServiceDeadline['service'],string>={
  review:'Проверка и документы',video:'Видеоразбор',consultation:'Консультация',
};

function ServiceDeadlines({order,asOf:now}:{order:ServiceOrder;asOf:number}){
  const meeting=order.consultationAt&&['offered','scheduled'].includes(order.consultationStatus)
    ?Date.parse(order.consultationAt):null;
  return <section className="opd-deadlines" aria-label="Сроки исполнения">
    {order.deadlines?.map(({service,dueAt,done})=>{
      const late=service==='consultation'&&!done&&meeting!==null&&
        meeting+order.snapshot.consultationMinutes*60000>dueAt;
      return <div key={service} data-service={service} data-urgency={done?'done':deadlineState(dueAt,now)}>
        <strong>{serviceNames[service]}</strong>
        <ReviewDeadline dueAt={dueAt} asOf={now} done={done}/>
        {late&&<p className="opd-late-meeting">
          {order.google?.sync==='conflict'||order.google?.sync==='pending'?'Время в заказе':
            order.consultationStatus==='offered'?'Предложенное время':'Начало встречи'} — {dateFormat.format(meeting)} МСК.
          Встреча выходит за срок исполнения.
        </p>}
      </div>;
    })}
  </section>;
}

function AwaitingVersion({paidAt,dueAt,asOf}:{paidAt:number;dueAt:number;asOf:number}){
  const urgency=deadlineState(dueAt,asOf);
  return <div className="opd-handoff" data-urgency={urgency}>
    <strong>Ждём версию от клиента с <time dateTime={new Date(paidAt).toISOString()}>{dateFormat.format(paidAt)} МСК</time></strong>
    <p>{urgency==='overdue'
      ?'Срок прошёл. Заказ остаётся открытым, клиент может передать версию без повторной оплаты. Исходный срок сохраняется.'
      :'Срок исполнения идёт с момента оплаты, в том числе во время ожидания.'}</p>
    <p>Клиенту нужно открыть заказ в «Моих документах», выбрать версию и нажать «Отправить Андрею». Только после этого проверяющему откроются текст договора и чат.</p>
  </div>;
}

type ReminderInfo=NonNullable<TaskDetail['handoff']>;
const reminderReason:Record<NonNullable<ReminderInfo['reason']>,string>={
  hold:'Доставка писем по заказу приостановлена.',
  test:'Для тестового заказа письма отключены.',
  disabled:'Отправка напоминаний отключена. Проверьте настройки почты.',
  recipient:'Адрес получателя недоступен. Проверьте доставку в карточке заказа.',
  cooldown:'Ещё не прошло 24 часа с прошлого напоминания.',
  pending:'Предыдущее письмо ещё обрабатывается.',
  early:'Напомнить вручную можно после наступления срока.',
};
const reminderState:Record<string,string>={
  accepted:'Почтовый сервис принял письмо',failed:'Не удалось подтвердить отправку',
  pending:'Письмо в очереди',sending:'Письмо отправляется',cancelled:'Отправка отменена',
};

function HandoffReminder({info,disabled,busy,send}:{
  info:ReminderInfo; disabled:boolean; busy:boolean; send:(requestId:string)=>Promise<boolean>;
}){
  const [confirm,setConfirm]=useState(false);
  const sending=useRef(false);
  const requestId=useRef<string|null>(null);
  const {last,availableAt,reason,canRemind}=info;
  async function submit(){
    if(disabled||!canRemind||sending.current)return;
    sending.current=true;
    try{
      // A lost response must not turn a retry into a second email request.
      requestId.current??=crypto.randomUUID();
      if(await send(requestId.current))requestId.current=null;
    }finally{
      sending.current=false;
      setConfirm(false);
    }
  }
  return <section className="opd-handoff-reminder" aria-label="Напоминание о выборе версии" data-reason={reason}>
    <h3><Mail size={16} aria-hidden="true"/>Напоминание о выборе версии</h3>
    <p>Письмо можно отправить раз в 24 часа. Автоматические напоминания тоже учитываются.</p>
    <div aria-live="polite">
      {last&&<p className="opd-reminder-last" data-state={last.state}>
        {reminderState[last.state]??'Последнее напоминание'} · <time dateTime={new Date(last.at).toISOString()}>{dateFormat.format(last.at)} МСК</time>
      </p>}
      {!canRemind&&(reason==='cooldown'&&availableAt!=null
        ?<p className="opd-reminder-next">Следующее напоминание доступно с <time dateTime={new Date(availableAt).toISOString()}>{dateFormat.format(availableAt)} МСК</time>.</p>
        :<p>{reason&&reminderReason[reason]||'Напоминание сейчас недоступно.'}</p>)}
    </div>
    <button className="button secondary" type="button" disabled={disabled||!canRemind}
      aria-haspopup="dialog" onClick={()=>setConfirm(true)}>Напомнить клиенту</button>
    {confirm&&canRemind&&<AdminConfirmation title="Напомнить клиенту о выборе версии?" confirmLabel="Отправить напоминание"
      pending={busy} disabled={disabled} onCancel={()=>setConfirm(false)} onConfirm={submit}>
      <p>Клиент получит письмо с просьбой выбрать версию в личном кабинете. Текст договора и вложения в письмо не попадут.</p>
    </AdminConfirmation>}
  </section>;
}

function RequestChanges({order,disabled,send}:{
  order:ServiceOrder;disabled:boolean;send:(data:object)=>Promise<boolean>;
}){
  const [open,setOpen]=useState(false);
  const [reason,setReason]=useState('');
  const attempt=useRef<string|null>(null);
  const sending=useRef(false);
  const review=order.review!;
  const valid=reason.trim().length>=5&&reason.length<=1000;
  if(!open)return <button className="button secondary" type="button" disabled={disabled}
    onClick={()=>setOpen(true)}>Отправить на доработку</button>;
  return <form className="version-request ym-hide-content" onSubmit={async event=>{
    event.preventDefault();
    if(disabled||!valid||sending.current)return;
    sending.current=true;
    attempt.current??=crypto.randomUUID();
    try{
      const ok=await send({action:'request_changes',reason:reason.trim(),requestId:attempt.current,
        expectedHandoff:review.handoff,revision:review.draftRevision});
      if(ok){setReason('');setOpen(false);}
    }finally{sending.current=false;}
  }}>
    <label>Что нужно исправить?
      <textarea required minLength={5} maxLength={1000} rows={3} value={reason} disabled={disabled}
        placeholder="Например, уточните срок передачи товара в пункте 2.1."
        onChange={event=>{attempt.current=null;setReason(event.target.value)}}/>
    </label>
    <small>От 5 до 1 000 знаков · {reason.length} / 1 000</small>
    <p>Клиент увидит комментарий в чате. До его ответа выдача приостановится. После ответа редактор откроет новую версию клиента. Ваш сохранённый текст останется в истории. Срок заказа прежний.</p>
    <div className="version-actions">
      <button type="submit" className="button primary" disabled={!valid||disabled}>Запросить правки</button>
      <button type="button" className="text-button" disabled={disabled} onClick={()=>setOpen(false)}>Отмена</button>
    </div>
  </form>;
}

function ReviewPreview({endpoint,handoff,requested}:{endpoint:string;handoff?:number;requested?:boolean}) {
  const [preview,setPreview]=useState<ReviewRecord|ApiError>();
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const request=new AbortController();
    requestJson<ReviewDetails>(endpoint+'/review',{cache:'no-store',signal:request.signal},'open')
      .then(data=>{
        if(request.signal.aborted)return;
        if(!data.snapshot||data.review.handoff!==handoff||!!data.review.changesRequested!==!!requested)
          throw new ApiError(409,'Переданная версия изменилась. Обновите карточку.','CONFLICT','open');
        setPreview({...data,snapshot:data.snapshot});
      })
      .catch(cause=>{if(!request.signal.aborted)setPreview(asClientError(cause,'open'));});
    return ()=>request.abort();
  },[endpoint,retry,handoff,requested]);
  if(!preview)return <p role="status">Загружаем переданную версию…</p>;
  if(preview instanceof ApiError)return <div className="opd-error">
    <CriterionError error={preview}/>
    <button className="button secondary" type="button" onClick={()=>{setPreview(undefined);setRetry(n=>n+1);}}>Повторить загрузку</button>
  </div>;
  const text=preview.snapshot.sections.map(section=>[section.title,section.content].join('\n')).join('\n\n').trim();
  return <>
    <div className="opd-preview" role="region" aria-label="Начало переданного договора">
      <strong>{preview.snapshot.title}</strong><p>{text.length>600?text.slice(0,600)+'…':text}</p>
    </div>
    {preview.reason&&<p className="version-reason"><strong>Ваш запрос клиенту</strong>{preview.reason}</p>}
    {preview.draft&&<PriorDraft draft={preview.draft}/>}
    <ReviewHistory data={preview} endpoint={endpoint} reviewer/>
  </>;
}

export function OperatorTaskDetail({id,refresh,close,changed}:Props) {
  const [page,setPage]=useState(1);
  const [result,setResult]=useState<Result|null>(null);
  const [notice,setNotice]=useState('');
  const [actionError,setActionError]=useState<ApiError|null>(null);
  const [busy,setBusy]=useState(false);
  const [retry,setRetry]=useState(0);
  const back=useRef<HTMLButtonElement>(null);
  const key=[id,refresh,page,retry].join(':');
  useEffect(()=>back.current?.focus(),[]);
  // Once submitted, chat already supplies live order changes. While waiting,
  // refresh the status without remounting the card or requesting the contract.
  const waiting=useEffectEvent(()=>result?.data?.order.review?.status==='waiting');
  useEffect(()=>{
    const request=new AbortController();
    let pending=false;
    async function read(){
      if(pending||request.signal.aborted)return;
      pending=true;
      try{
        const signal=AbortSignal.any([request.signal,AbortSignal.timeout(15000)]);
        const data=await requestJson<TaskDetail>('/api/admin/tasks/'+encodeURIComponent(id)+'?page='+page,{cache:'no-store',signal},'open');
        if(!request.signal.aborted)setResult(previous=>{
          // A chat update may contain a newer order while this history page loads.
          const latest=previous?.data?.order;
          if(latest?.id===id&&latest.version>data.order.version)return {key,data:{...data,order:latest}};
          return {key,data};
        });
      }catch(cause){
        if(request.signal.aborted)return;
        const error=asClientError(cause,'open');
        // Keep drafts across paging failures. An expired session or revoked access clears the data immediately.
        setResult(previous=>({key,error,data:[401,403,404].includes(error.status)?undefined:previous?.data}));
      }finally{pending=false}
    }
    function poll(){if(!document.hidden&&waiting())void read();}
    void read();
    const timer=window.setInterval(poll,30000);
    document.addEventListener('visibilitychange',poll);
    return ()=>{
      request.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',poll);
    };
  },[id,key,page]);
  const data=result?.data;
  const order=data?.order;
  const review=order?.review;
  const access=order?resultAccess(order):undefined;
  const hasService=access&&(access.review||access.video||access.consultation);
  const asOf=useDeadlineClock(hasService&&!order?.complete?data?.asOf:undefined);
  const canFulfill=hasService&&(!review || Boolean(review.canReview && review.status!=='waiting' && data?.documentAvailable));
  const loading=result?.key!==key;
  const currentError=loading?undefined:result?.error;
  const disabled=busy||loading||Boolean(currentError);
  const endpoint='/api/service-orders/'+encodeURIComponent(id);
  function refreshOrder(message='') {
    setActionError(null);setNotice(message);setPage(1);changed();
  }
  function updated(next:ServiceOrder){
    if(!order||next.id!==order.id||next.version<order.version)return;
    const started=order.review?.status==='submitted'&&next.review?.status==='working';
    if(next.version===order.version&&!started)return;
    const restricted=accessKey(next)!==accessKey(order);
    // Keep an open editor through ordinary updates. A change of rights must
    // remove controls and cached previews before the detail refresh resolves.
    if(restricted)setBusy(false);
    setResult(previous=>previous?.data&&(previous.data.order.version<next.version||(started&&previous.data.order.version===next.version&&previous.data.order.review?.status==='submitted'))
      ?{...previous,data:{...previous.data,order:next}}:previous);
    if(restricted||next.review?.handoff!==review?.handoff||next.review?.changesRequested!==review?.changesRequested)refreshOrder();
  }
  async function run(action:()=>Promise<unknown>,message:string) {
    if (disabled) return false;
    setActionError(null);setNotice('');setBusy(true);
    try {
      await action();
      refreshOrder(message);
      return true;
    } catch (cause) {
      const error=asClientError(cause,'save');
      if (review && [401,403,404].includes(error.status)) {
        setResult(null);
        refreshOrder(error.message);
      } else if (error.status===409||(review?.status==='waiting'&&error.status===429)) refreshOrder(error.message);
      else setActionError(error);
      return false;
    } finally {setBusy(false);}
  }
  function update(payload:object,message:string) {
    return run(()=>requestJson(endpoint,{method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...payload,version:order?.version})},'save'),message);
  }
  function remind(requestId:string) {
    return run(()=>requestJson('/api/admin/tasks/'+encodeURIComponent(id),{
      method:'POST',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'remind',requestId}),
    },'save',value=>!!value&&typeof value==='object'&&'queued' in value&&value.queued===true),
    'Запрос на напоминание принят. Статус письма появится в карточке.');
  }
  function startReview() {
    return run(()=>requestJson(endpoint+'/review',{method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'start',...((review?.handoff??1)>1?{expectedHandoff:review?.handoff}:{})})},'save'),'Договор взят в работу.');
  }
  function requestChanges(data:object){
    return run(()=>requestJson(endpoint+'/review',{method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(data),signal:AbortSignal.timeout(15000)},'save'),'Запрос отправлен в чат. Ждём исправленную версию клиента.');
  }
  function sign(file:File,version:number) {
    return run(async()=>{
      if (!file.size||file.size>5*1024*1024) throw new ApiError(400,'Выберите непустой PDF размером до 5 МБ.','VALIDATION_ERROR','save');
      return requestJson(endpoint+'/signature',{method:'PUT',headers:{'Content-Type':'application/pdf','X-Order-Version':String(version)},body:file},'save');
    },'Подписанный PDF доступен клиенту.');
  }

  return <section className="operator-detail" aria-label="Карточка задачи">
    <button ref={back} type="button" className="opd-back" onClick={close} disabled={busy}><ArrowLeft size={16}/>К очереди</button>
    {notice&&<p className="opd-notice" role="status">{notice}</p>}
    {currentError&&<div className="opd-error"><CriterionError error={currentError}/>
      <button type="button" className="button secondary" onClick={()=>setRetry(n=>n+1)}>Обновить карточку</button></div>}
    {!data&&!currentError&&<p role="status">Загружаем задачу…</p>}
    {data&&order&&access&&<>
      <header className="opd-header">
        <h1>{data.context.title}</h1>
        {data.context.email&&<p><Mail size={15}/><span>{data.context.email}</span></p>}
      </header>
      {hasService&&!!order.deadlines?.length&&<ServiceDeadlines order={order} asOf={asOf}/>}
      <div className="opd-layout"><div className="opd-work">
        <CriterionError error={actionError} onDismiss={()=>setActionError(null)}/>
        {access.pending?<p className="opd-card" role="status">Идёт сверка частичного возврата. До решения администратора {review?.status==='waiting'?'доступна история заказа.':'доступны чат и история заказа.'}</p>:
          order.paid ? <>
          {!hasService&&<p className="opd-card">После возврата дополнительных услуг для исполнения не осталось.</p>}
          {review&&hasService&&<section id="review-document" tabIndex={-1} className="opd-card opd-review" aria-label="Проверка договора">
            <header className="opd-card-heading">
              <span className="opd-icon"><FileText size={20}/></span>
              <div><h2>{review.number?'Версия №'+review.number:access.review?'Проверка договора':'Версия для исполнения заказа'}</h2>
                {review.submittedAt&&<p>Передана {dateFormat.format(review.submittedAt)} МСК</p>}
              </div>
              <span className={'opd-state'+(review.status==='issued'?' opd-state-done':'')} data-review={review.changesRequested?'rework':review.status}>
                {!access.review&&review.status!=='waiting'?'Передан для исполнения':review.changesRequested?'Ждём правок клиента':{waiting:'Ожидает выбора версии',submitted:'Передан на проверку',working:'На проверке',issued:'Проверен'}[review.status]}
              </span>
            </header>
            {review.submittedAt!=null&&review.submittedAt>=review.dueAt&&<div className="opd-late-handoff">
              Клиент передал версию после наступления срока. Срок остался прежним.
            </div>}
            {review.status==='waiting'?<>
                <AwaitingVersion paidAt={data.context.paidAt} dueAt={review.dueAt} asOf={asOf}/>
                {review.canReview&&data.handoff&&asOf>=review.dueAt&&!order.complete&&
                  <HandoffReminder key={data.handoff.last?.at??'first'} info={data.handoff} disabled={disabled} busy={busy} send={remind}/>}
                <div className="opd-actions"><button type="button" className="button secondary" disabled={disabled}
                  onClick={()=>refreshOrder()}>Обновить статус</button></div>
              </>
              : !review.canReview?<p>Текст и результаты доступны только клиенту и назначенному проверяющему.</p>
              : !data.documentAvailable?<p>Переданная версия недоступна.</p>
              : <>
                <ReviewPreview key={[accessKey(order),review.handoff,review.changesRequested].join(':')} endpoint={endpoint} handoff={review.handoff} requested={review.changesRequested}/>
                {review.changesRequested&&<p role="status">Редактирование и выдача возобновятся, когда клиент отправит исправленную версию. Срок заказа не меняется.</p>}
                <div className="opd-actions">
                  {access.review&&review.status==='submitted'&&<button className="button primary" type="button" disabled={disabled}
                    onClick={()=>void startReview()}>Взять в работу</button>}
                  {access.review&&review.status==='working'&&!review.changesRequested&&<ReviewerEditor key={order.id+':'+review.handoff} onClosed={()=>refreshOrder()} endpoint={endpoint+'/editor'} disabled={disabled}
                    onIssued={()=>refreshOrder('Выдача подтверждена. Комплект доступен клиенту.')}/>}
                  <a className="text-button" href="#order-chat">К чату с клиентом</a>
                  <a className="button secondary" href={endpoint+'/document'}><Download size={16}/>Скачать договор Word</a>
                </div>
                {access.contract&&access.review&&review.canRequestChanges&&!order.issueNumber&&
                  <RequestChanges key={[id,review.handoff,review.draftRevision].join(':')} order={order} disabled={disabled} send={requestChanges}/>}
              </>}
          </section>}
          <ReviewResults order={order} reviewer={{busy:disabled,setBusy,refresh:refreshOrder}}/>
          {access.review&&order.snapshot.signature&&!hasReviewResults(order)&&(!review||(review.canReview&&order.signatureReady))&&
          <section className="opd-card" aria-label="Подписанный договор">
            <header className="opd-card-heading"><span className="opd-icon"><FileText size={20}/></span>
              <div><h2>Подписанный договор</h2></div>
              <span className={'opd-state'+(order.signatureReady?' opd-state-done':'')}>{order.signatureReady?'Выдан':'Ожидает подписи'}</span>
            </header>
            {(!review||order.signatureReady)&&<div className="opd-files">
              {!review&&(data.documentAvailable?<a className="button secondary" href={endpoint+'/document'}><Download size={16}/>Скачать договор Word</a>:<p>Исходный договор удалён.</p>)}
              {order.signatureReady&&<a className="text-button" href={endpoint+'/signature'}>Скачать выданный PDF</a>}
            </div>}
            {!review&&<><label className="opd-upload-label">{order.signatureReady?'Заменить подписанный PDF':'Выдать подписанный PDF'} · до 5 МБ
              <input type="file" accept=".pdf,application/pdf" disabled={disabled} onChange={event=>{
                const file=event.target.files?.[0];event.target.value='';
                if(file)void sign(file,order.version);
              }}/>
            </label>
            <small className="opd-help">Выбранный PDF появится в кабинете клиента сразу после загрузки.</small></>}
          </section>}
          {!review&&!access.review&&hasService&&data.documentAvailable&&<a className="button secondary" href={endpoint+'/document'}>
            <Download size={16}/>Скачать договор Word</a>}
          {canFulfill&&access.video&&order.snapshot.video&&<OrderVideoUpload order={order} busy={disabled} setBusy={setBusy}
            refresh={refreshOrder}/>}
          {canFulfill&&access.consultation&&order.snapshot.consultationMinutes>0&&<OperatorConsultation
            key={order.consultationStatus+'-'+order.consultationAt} order={order} busy={disabled} update={update} refreshOrder={refreshOrder}/>}
        </> : <p className="opd-card">Оплата возвращена. Выдача материалов закрыта.</p>}
        <OrderChat order={order} reviewer onOrder={updated} videoControls={canFulfill&&access.video?{busy:disabled,setBusy,refresh:refreshOrder}:undefined}/>
      </div>
      <aside className="opd-aside" aria-label="Сведения о заказе">
        <section className="opd-summary"><h2><ReceiptText size={17}/>Заказ</h2>
          <strong className="opd-package">{order.snapshot.name}</strong>
          <span className="opd-price">{rubles(order.snapshot.amount)}</span>
          <dl><div><dt>Статус</dt><dd className={order.paid?'opd-positive':''}>{order.isTest?'Тестовый заказ · без списания':order.paymentStatus==='PARTIAL_REFUNDED'?'Частичный возврат':order.paid?'Оплачено':'Возврат'}</dd></div>
            <div><dt>Дата оплаты</dt><dd>{dateFormat.format(data.context.paidAt)} МСК</dd></div>
            {hasService&&review&&!order.deadlines?.length&&<div><dt>Срок от оплаты</dt>
              <dd><ReviewDeadline dueAt={review.dueAt} asOf={asOf} done={order.complete}/></dd></div>}
            <div className="opd-id"><dt>Номер заказа</dt><dd>{id}</dd></div></dl>
          {order.snapshot.terms.length>0&&<details><summary>Условия на момент покупки</summary>
            <ul>{order.snapshot.terms.map((term,index)=><li key={index}>{term}</li>)}</ul></details>}
        </section>
        <section className="opd-history" aria-busy={loading}><h2><History size={17}/>История исполнения</h2>
          {loading&&<p role="status">Обновляем историю…</p>}
          {!loading&&data.history.length===0&&<p>Действий по заказу пока нет.</p>}
          {!loading&&data.history.length>0&&<ol>{data.history.map(event=><li key={event.id}>
            <strong>{events[event.action]||'Изменение заказа'}</strong>
            <time dateTime={new Date(event.at).toISOString()}>{dateFormat.format(event.at)} МСК</time>
            <span>{event.actorName}</span>
          </li>)}</ol>}
          {(page>1||data.hasMore)&&<nav aria-label="Страницы истории">
            <button type="button" aria-label="Назад" disabled={busy||loading||page===1} onClick={()=>setPage(n=>n-1)}><ChevronLeft size={18}/></button>
            <span>Страница {page}</span>
            <button type="button" aria-label="Далее" disabled={busy||loading||!data.hasMore} onClick={()=>setPage(n=>n+1)}><ChevronRight size={18}/></button>
          </nav>}
        </section>
      </aside></div>
    </>}
  </section>;
}
