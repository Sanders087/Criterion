'use client';

import {useState} from 'react';
import {ArrowLeft, CheckCheck} from 'lucide-react';
import {ApiError, requestJson} from '../lib/criterion/client-session';
import type {WorkingCopy} from '../lib/criterion/review-editor';
import {CriterionError} from './criterion-error';
import './review-confirmation.css';

export type Approval = {number:number;revision:number;confirmedAt:number};
type Preview = Omit<WorkingCopy,'updatedAt'> & {
  token:string;number:number;recipient:string;sourceVersion:number;isTest?:boolean;
};
type Pending = {preview:Preview;requestId:string};
export type IssueState = {pending?:Pending;error?:ApiError};

const headers={'Content-Type':'application/json'};

export async function prepareIssue(endpoint:string,draft:WorkingCopy,sourceVersion:number,signal:AbortSignal){
  const {preview}=await requestJson<{preview:Preview}>(endpoint+'/preview',{
    method:'POST',headers,body:JSON.stringify({revision:draft.revision}),signal,cache:'no-store',
  },'open');
  // Never ask for approval of content that differs from the saved copy currently open.
  if(!preview?.token||!preview.recipient?.trim()||!Number.isSafeInteger(preview.number)||preview.number<1||
    preview.revision!==draft.revision||preview.sourceVersion!==sourceVersion||preview.title!==draft.title||
    !Array.isArray(preview.sections)||preview.sections.length!==draft.sections.length||
    preview.sections.some((section,i)=>section.id!==draft.sections[i].id||
      section.title!==draft.sections[i].title||section.content!==draft.sections[i].content))
    throw new ApiError(409,'Предпросмотр устарел.');
  return {preview,requestId:crypto.randomUUID()};
}

export async function confirmIssue(endpoint:string,{preview,requestId}:Pending,signal:AbortSignal){
  const {token,revision,number}=preview;
  const {approval}=await requestJson<{approval:Approval}>(endpoint+'/issue',{
    method:'POST',headers,body:JSON.stringify({token,revision,requestId,confirm:true}),signal,cache:'no-store',
  },'save');
  if(approval?.revision!==revision||approval.number!==number||!Number.isFinite(approval.confirmedAt))
    throw new ApiError(0,'Не удалось получить подтверждение. Повторите попытку.','CLIENT_RESPONSE_INVALID','save');
  return approval;
}

type Props = {
  state:IssueState;busy:boolean;back:()=>void;submit:()=>void;reload:()=>void;
};

export function ReviewConfirmation({state,busy,back,submit,reload}:Props){
  const [checked,setChecked]=useState(false);
  const preview=state.pending?.preview;
  const error=state.error??null;
  return <section className="review-confirmation" aria-label={preview||error?'Предпросмотр выдачи':undefined}>
    {error?.status===409?<div className="re-notice">
      <h3 role="alert">Предпросмотр устарел</h3>
      <p>Проверьте актуальную редакцию и статус выдачи, прежде чем продолжать.</p>
      <button type="button" className="button primary" onClick={reload}>Загрузить актуальную редакцию</button>
    </div>:!preview?<div className="re-notice">
      {error?<><CriterionError error={error}/>
        <div>
          <button type="button" className="button secondary" onClick={back}>Вернуться к редактированию</button>
          <button type="button" className="button primary" onClick={submit}>Повторить предпросмотр</button>
        </div>
      </>:<p role="status">Готовим предпросмотр…</p>}
    </div>:<>
      <div className="rc-summary">
        <h3>Комплект №{preview.number}</h3>
        <span>Версия клиента №{preview.sourceVersion}</span><span>{preview.revision?'Редакция №'+preview.revision:'Без правок'}</span>
        <p>Получатель <bdi>{preview.recipient}</bdi></p>
        {preview.isTest&&<p role="status">Тестовый заказ. Вместо печати и подписи в PDF будет макет.</p>}
      </div>
      <div className="rc-scroll" tabIndex={0}>
        <article aria-label="Договор без печати и подписи">
          <div>Предпросмотр без печати и подписи</div>
          <h3>{preview.title}</h3>
          {preview.sections.map(section=><section key={section.id}>
            {section.id!=='parties'&&<h4>{section.title}</h4>}
            <p>{section.content}</p>
          </section>)}
        </article>
      </div>
      <footer className="rc-actions">
        <label><input type="checkbox" checked={checked} disabled={busy}
          onChange={event=>setChecked(event.target.checked)}/>
          Подтверждаю выдачу комплекта №{preview.number}. Я проверил текст и адрес получателя.
        </label>
        <CriterionError error={error}/>
        <div>
          <button type="button" className="text-button" disabled={busy} onClick={back}>
            <ArrowLeft size={16} aria-hidden="true"/>Вернуться к редактированию
          </button>
          <button type="button" className="button primary" disabled={!checked||busy} onClick={()=>{if(checked)submit()}}>
            <CheckCheck size={16} aria-hidden="true"/>{busy?'Подтверждаем…':'Подтвердить выдачу'}
          </button>
        </div>
      </footer>
    </>}
  </section>;
}
