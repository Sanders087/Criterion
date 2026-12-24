'use client';
import {useEffect,useRef,useState} from 'react';
import {ApiError,asClientError,requestJson} from '../lib/criterion/client-session';
import {CriterionError} from './criterion-error';
import {History} from 'lucide-react';
import type {ReviewDetails,ReviewSnapshot} from '../lib/criterion/order-review';
import type {WorkingCopy} from '../lib/criterion/review-editor';
import {changedClauses,textChanges} from '../lib/criterion/review-diff';
import './review-changes.css';

export type ReviewRecord=ReviewDetails&{snapshot:ReviewSnapshot};

type Content=Pick<ReviewSnapshot,'title'|'sections'>;
const localDate=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',timeZoneName:'shortOffset'});
const staffDate=new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium',timeStyle:'short',timeZone:'Europe/Moscow'});
const sentAt=(at:number,reviewer:boolean)=>reviewer?staffDate.format(at)+' МСК':localDate.format(at);

function Clause({previous,current,label}:{previous:string;current:string;label:string}){
  const parts=textChanges(previous,current);
  return <div>
    <strong>{label}</strong>
    {previous&&<p><span>Было</span>{parts.map(({kind,text},i)=>kind==='same'?text:
      kind==='delete'?<del key={i}>{text}</del>:null)}</p>}
    {current&&<p><span>Стало</span>{parts.map(({kind,text},i)=>kind==='same'?text:
      kind==='insert'?<ins key={i}>{text}</ins>:null)}</p>}
  </div>;
}

export function Comparison({previous,current,label}:{previous:Content;current:Content;label:string}){
  const clauses=changedClauses(previous,current);
  return <section className="version-comparison" aria-label={label}>
    <h4>{label}</h4>
    {!clauses.length?<p>Текст совпадает с отправленной версией.</p>:<>
      <div className="version-clauses" tabIndex={0} role="group" aria-label="Изменённые фрагменты">
        {clauses.map((clause,i)=><Clause key={i} {...clause}/>)}
      </div>
    </>}
  </section>;
}

export function PriorDraft({draft}:{draft:WorkingCopy}){
  return <details className="version-archive">
    <summary>Мой сохранённый текст до доработки</summary>
    <p>Личная копия от {sentAt(draft.updatedAt,true)}. Клиент её не видит.</p>
    <FullText content={draft}/>
  </details>;
}
function FullText({content}:{content:Content}){
  return <article className="version-source" tabIndex={0}>
    <h4>{content.title}</h4>
    {content.sections.map(section=><div key={section.id}><strong>{section.title}</strong><p>{section.content}</p></div>)}
  </article>;
}

export function ReviewHistory({data,endpoint,reviewer=false}:{data:ReviewRecord;endpoint:string;reviewer?:boolean}){
  const [history,setHistory]=useState(data.history??[]);
  const [hasEarlier,setEarlier]=useState(data.hasEarlier);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState<ApiError|null>(null);
  const request=useRef<AbortController|null>(null);
  const [offset,setOffset]=useState(0);
  useEffect(()=>()=>request.current?.abort(),[]);
  async function loadEarlier(){
    if(!history.length||request.current)return;
    const controller=new AbortController();
    request.current=controller;
    setLoading(true);setError(null);
    const before=history[0].handoff;
    try{
      const next=await requestJson<ReviewDetails>(endpoint+'/review?beforeHandoff='+before,
        {cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])},'open');
      if(controller.signal.aborted)return;
      if(next.review.handoff!==data.review.handoff||!next.history?.length||next.history.some(item=>item.handoff>=before))
        throw new ApiError(409,'История изменилась. Обновите заказ.');
      setHistory([...next.history,...history]);
      setOffset(history.length);
      setEarlier(next.hasEarlier);
    }catch(cause){
      if(!controller.signal.aborted)setError(asClientError(cause,'open'));
    }finally{
      request.current=null;
      if(!controller.signal.aborted)setLoading(false);
    }
  }
  const old=history[history.length-1-offset];
  if(!old)return null;
  const label='Изменения с версии '+old.snapshot.number+' до '+data.snapshot.number;
  return <div className="version-history ym-hide-content">
    {history.length>1&&<label>Сравнить с предыдущей отправкой
      <select value={offset} onChange={event=>setOffset(Number(event.target.value))}>
        {history.slice().reverse().map(({handoff,submittedAt,snapshot},i)=>
          <option value={i} key={handoff}>Версия {snapshot.number} · {sentAt(submittedAt,reviewer)}</option>)}
      </select>
    </label>}
    {hasEarlier&&<button type="button" className="text-button" disabled={loading} onClick={loadEarlier}>
      {loading?'Загружаем версии…':'Показать более ранние отправки'}
    </button>}
    <CriterionError error={error}/>
    {old.reason&&<p className="version-reason"><strong>Что просил изменить Андрей</strong>{old.reason}</p>}
    <Comparison previous={old.snapshot} current={data.snapshot} label={label}/>
    <details key={old.handoff} className="version-archive">
      <summary><History aria-hidden="true" size={15}/>Версия {old.snapshot.number} от {sentAt(old.submittedAt,reviewer)}</summary>
      <FullText content={old.snapshot}/>
    </details>
    {reviewer&&old.draft&&<PriorDraft key={'draft-'+old.handoff} draft={old.draft}/>}
  </div>;
}
