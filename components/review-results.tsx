'use client';

import {useEffect, useRef, useState, type FormEvent} from 'react';
import {Download, FilePenLine} from 'lucide-react';
import {ApiError, asClientError, requestJson} from '../lib/criterion/client-session';
import type {ServiceOrder} from '../lib/criterion/packages';
import {resultAccess} from './order-access';
import {CriterionError} from './criterion-error';
import './review-results.css';

type Issue = {number:number;revision:number;confirmedAt:number;docxHash:string;pdfHash:string};
type Reviewer = {busy:boolean;setBusy:(value:boolean)=>void;refresh:(message?:string)=>void};
const dateFormat = new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium',timeStyle:'short'});

export function hasReviewResults(order:ServiceOrder){
  return !!order.review&&resultAccess(order).review&&(order.issueNumber??0)>0;
}

export function IssueDownloads({endpoint,number}:{endpoint:string;number:number}){
  if(!Number.isSafeInteger(number)||number<1)return null;
  const path=endpoint+'/issues/'+number;
  return <div className="review-downloads">
    <a href={path+'/word'} download referrerPolicy="no-referrer"><Download aria-hidden="true" size={16}/>Скачать Word</a>
    <a href={path+'/pdf'} download referrerPolicy="no-referrer"><Download aria-hidden="true" size={16}/>Скачать PDF</a>
  </div>;
}

function Correction({endpoint,number,reviewer}:{endpoint:string;number:number;reviewer:Reviewer}){
  const [open,setOpen]=useState(false);
  const [reason,setReason]=useState('');
  const [error,setError]=useState<ApiError|null>(null);
  const pending=useRef(false);
  const attempt=useRef<{reason:string;requestId:string}|null>(null);
  const valid=reason.trim().length>=5&&reason.length<=1000;
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!valid||pending.current||reviewer.busy)return;
    pending.current=true;
    reviewer.setBusy(true);setError(null);
    try {
      const text=reason.trim();
      if(attempt.current?.reason!==text)attempt.current={reason:text,requestId:crypto.randomUUID()};
      const {review}=await requestJson<{review:{status:string}}>(endpoint+'/correction',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({number,...attempt.current}),signal:AbortSignal.timeout(30000),
      },'save');
      if(review?.status!=='working')throw new ApiError(409,'Обновите заказ и проверьте статус исправления.');
      setOpen(false);setReason('');
      reviewer.refresh('Откройте редактор, внесите исправления и подтвердите выдачу нового комплекта.');
    } catch(cause){
      const problem=asClientError(cause,'save');
      if([401,403,404,409].includes(problem.status))reviewer.refresh(problem.message);
      else setError(problem);
    } finally {pending.current=false;reviewer.setBusy(false);}
  }
  if(!open)return <button type="button" className="text-button" disabled={reviewer.busy} onClick={()=>setOpen(true)}>
    <FilePenLine size={16} aria-hidden="true"/>Исправить мою ошибку
  </button>;
  return <form className="review-correction" onSubmit={submit}>
    <p>Свою ошибку вы исправляете бесплатно. Если клиент изменил исходные условия, ему нужно оформить новый заказ.</p>
    <label>Причина исправления
      <textarea rows={3} minLength={5} maxLength={1000} value={reason} autoComplete="off" disabled={reviewer.busy}
        placeholder="Что именно нужно исправить?" onChange={event=>{setReason(event.target.value);setError(null)}}/>
    </label>
    <small>От 5 до 1 000 знаков. Комплект №{number} останется доступен клиенту.</small>
    <CriterionError error={error}/>
    <div>
      <button className="button primary" disabled={!valid||reviewer.busy} type="submit">Начать исправление</button>
      <button className="text-button" disabled={reviewer.busy} type="button"
        onClick={()=>{setOpen(false);setReason('');setError(null)}}>Отменить</button>
    </div>
  </form>;
}

function IssueList({endpoint,latest,reviewer}:{endpoint:string;latest:number;reviewer?:Reviewer}){
  const [issues,setIssues]=useState<Issue[]>([]);
  const [error,setError]=useState<ApiError|null>(null);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const request=new AbortController();
    requestJson<{issues:Issue[]}>(endpoint+'/issues',{
      cache:'no-store',signal:AbortSignal.any([request.signal,AbortSignal.timeout(15000)]),
    },'open').then(result=>{
      if(request.signal.aborted)return;
      if(!result.issues?.length||result.issues[0].number<latest)
        throw new ApiError(409,'Не удалось найти актуальный комплект. Обновите статус заказа.');
      setIssues(result.issues);
    }).catch(cause=>{if(!request.signal.aborted)setError(asClientError(cause,'open'))});
    return ()=>request.abort();
  },[endpoint,latest,retry]);
  return <section className="review-results ym-hide-content" aria-label="Проверенные договоры">
    <h2>Проверенные договоры</h2>
    {error?<><CriterionError error={error}/><button type="button" className="text-button"
      onClick={()=>{setError(null);setRetry(n=>n+1)}}>Повторить загрузку</button></>:
      !issues.length?<p role="status">Загружаем файлы…</p>:<>
        {issues.map((issue,index)=><article key={issue.number} aria-label={'Комплект №'+issue.number}>
          <div>
            <h3>Комплект №{issue.number}</h3>
            {!index&&<span>Актуальный</span>}
            <small>{issue.revision?'Редакция №'+issue.revision:'Без правок'} · <time dateTime={new Date(issue.confirmedAt).toISOString()}>
              {dateFormat.format(issue.confirmedAt)}
            </time></small>
          </div>
          <IssueDownloads endpoint={endpoint} number={issue.number}/>
        </article>)}
        {!reviewer&&<p>Если условия сделки изменились, создайте новый договор в «Моих документах» и оформите новый заказ. Если заметили ошибку Андрея, напишите ему в чате.</p>}
        {reviewer&&issues[0].number===latest&&<Correction endpoint={endpoint} number={latest} reviewer={reviewer}/>}
      </>}
  </section>;
}

export function ReviewResults({order,reviewer}:{order:ServiceOrder;reviewer?:Reviewer}){
  if(!hasReviewResults(order)||!order.issueNumber||(reviewer&&!order.review?.canReview))return null;
  return <IssueList key={order.id+':'+order.issueNumber} endpoint={'/api/service-orders/'+encodeURIComponent(order.id)}
    latest={order.issueNumber} reviewer={order.review?.status==='issued'?reviewer:undefined}/>;
}
