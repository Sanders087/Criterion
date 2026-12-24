'use client';

import {useEffect, useRef, useState} from 'react';
import {CheckCheck, ChevronLeft, ChevronRight, Copy, FilePenLine, Save, X} from 'lucide-react';
import {ApiError, asClientError, requestJson} from '../lib/criterion/client-session';
import type {Section} from '../lib/criterion/domain';
import {sameReviewText} from '../lib/criterion/review-diff';
import type {WorkingCopy as Draft} from '../lib/criterion/review-editor';
import type {ReviewSnapshot} from '../lib/criterion/order-review';
import {CriterionError} from './criterion-error';
import {ReviewConfirmation, prepareIssue, confirmIssue, type Approval, type IssueState} from './review-confirmation';
import './reviewer-editor.css';

type EditorData = {draft:Draft; original:ReviewSnapshot; approval?:Approval};
type Mode = 'edit'|'source'|'compare';
const modes = [['edit','Редактировать'],['source','Исходник'],['compare','Сравнить']] as const;
const dateFormat = new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});

function changed(section:Section,other:Section){
  return section.title!==other.title||section.content!==other.content;
}

function hasExpectedSections(draft:Draft,original:ReviewSnapshot){
  return draft.sections.length>0&&draft.sections.length===original.sections.length&&
    draft.sections.every((section,i)=>section.id===original.sections[i].id);
}

function validationError(draft:Draft,original:ReviewSnapshot){
  if(!draft.title.trim()||draft.title.length>160)return 'Укажите название договора до 160 знаков.';
  const invalid=draft.sections.findIndex((section,i)=>
    (!section.title.trim()&&section.title!==original.sections[i].title)||section.title.length>200||section.content.length>18000
  );
  if(invalid>=0)return 'Проверьте раздел '+(invalid+1)+'. Нужен заголовок до 200 знаков и текст до 18 000 знаков.';
  if(!draft.sections.some(section=>section.content.trim()))return 'Заполните текст хотя бы одного раздела.';
}

// Mark the changed span in each paragraph. A long contract must not require a quadratic diff.
function highlight(value:string,other:string){
  if(value===other)return value;
  const lines=value.split('\n'),before=other.split('\n');
  if(lines.length!==before.length)return <mark>{value}</mark>;
  return lines.map((line,i)=>{
    const text=line.split(/([\s.,;:()!?«»—-]+)/),prior=before[i].split(/([\s.,;:()!?«»—-]+)/);
    const length=Math.min(text.length,prior.length);
    let start=0,end=0;
    while(start<length&&text[start]===prior[start])start++;
    while(end<length-start&&text[text.length-1-end]===prior[prior.length-1-end])end++;
    return <span key={i}>{i>0?'\n':''}{text.slice(0,start).join('')}
      {text.length-end>start&&<mark>{text.slice(start,text.length-end).join('')}</mark>}
      {text.slice(text.length-end).join('')}</span>;
  });
}

function ReadSection({source,other,index,original}:{source:Draft|ReviewSnapshot;other?:Draft|ReviewSnapshot;index:number;original:boolean}){
  const section=source.sections[index];
  const label=original?'Исходный текст':'Моя редакция';
  return <article aria-label={label} data-original={original}>
    <strong>{label}</strong>
    <h3>{other?highlight(source.title,other.title):source.title}</h3>
    {section.id!=='parties'&&<h4>{other?highlight(section.title,other.sections[index].title):section.title}</h4>}
    <p>{other?highlight(section.content,other.sections[index].content):section.content}</p>
  </article>;
}

function CopyDraft({draft}:{draft:Draft}){
  const [result,setResult]=useState<'copied'|'manual'>();
  const text=[draft.title,...draft.sections.map(section=>section.id==='parties'?section.content:[section.title,section.content].join('\n'))].join('\n\n');
  async function copy(){
    try {await navigator.clipboard.writeText(text);setResult('copied')}
    catch {setResult('manual')}
  }
  return <>
    <button className="button secondary" type="button" onClick={copy}><Copy size={16}/>Скопировать мои правки</button>
    {result==='copied'&&<small role="status">Текст договора скопирован</small>}
    {result==='manual'&&<label>Скопируйте текст вручную
      <textarea readOnly value={text} rows={5} onFocus={event=>event.target.select()}/>
    </label>}
  </>;
}

function EditorDialog({endpoint,close}:{endpoint:string;close:(issued:boolean)=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const saving=useRef<AbortController|null>(null);
  const attempt=useRef<{draft:Draft;requestId:string}|null>(null);
  const [data,setData]=useState<EditorData|null>(null);
  const [draft,setDraft]=useState<Draft|null>(null);
  const [error,setError]=useState<ApiError|null>(null);
  const [retry,setRetry]=useState(0);
  const [busy,setBusy]=useState(false);
  const [leaving,setLeaving]=useState(false);
  const [issue,setIssue]=useState<IssueState|null>(null);
  const [mode,setMode]=useState<Mode>('edit');
  const [index,setIndex]=useState(0);
  const stale=error?.status===409&&!!draft;
  const readOnly=busy||stale||!!data?.approval||!!issue;
  const dirty=!!(draft&&data&&(draft.title!==data.draft.title||draft.sections.some((section,i)=>changed(section,data.draft.sections[i]))));
  const invalid=draft&&data&&dirty?validationError(draft,data.original):undefined;
  const section=draft?.sections[index];

  useEffect(()=>{
    const element=dialog.current;
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const overflow=document.body.style.overflow;
    document.body.style.overflow='hidden';
    element?.showModal();
    return ()=>{
      saving.current?.abort();
      element?.close();
      document.body.style.overflow=overflow;
      previous?.focus({preventScroll:true});
    };
  },[]);

  useEffect(()=>{
    const request=new AbortController();
    requestJson<EditorData>(endpoint,{cache:'no-store',signal:request.signal},'open')
      .then(result=>{
        if(request.signal.aborted)return;
        if(!hasExpectedSections(result.draft,result.original))throw new ApiError(400,'Не удалось сопоставить разделы договора.');
        setData(result);setDraft(result.draft);
      })
      .catch(cause=>{if(!request.signal.aborted)setError(asClientError(cause,'open'))});
    return ()=>request.abort();
  },[endpoint,retry]);

  useEffect(()=>{
    if(!dirty&&!(busy&&issue?.pending))return;
    const warn=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=true};
    window.addEventListener('beforeunload',warn);
    return ()=>window.removeEventListener('beforeunload',warn);
  },[dirty,busy,issue?.pending]);

  function exit(){
    if(saving.current)return;
    if(dirty)setLeaving(true);
    else close(!!data?.approval);
  }
  function changeSection(patch:Partial<Pick<Section,'title'|'content'>>){
    if(!draft||readOnly)return;
    setError(null);
    setDraft({...draft,sections:draft.sections.map((entry,i)=>i===index?{...entry,...patch}:entry)});
  }
  async function save(){
    if(!draft||!data||!dirty||invalid||readOnly||saving.current)return;
    const request=new AbortController();
    saving.current=request;
    setBusy(true);setError(null);
    try {
      // Keep the key if a response was lost. Editing creates another draft object.
      if(attempt.current?.draft!==draft)attempt.current={draft,requestId:crypto.randomUUID()};
      const {revision,title,sections}=draft;
      const result=await requestJson<{draft:Draft}>(endpoint,{
        method:'PATCH',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({revision,title,sections,requestId:attempt.current.requestId}),
        signal:AbortSignal.any([request.signal,AbortSignal.timeout(30000)]),
      },'save');
      if(request.signal.aborted)return;
      if(!hasExpectedSections(result.draft,data.original))throw new ApiError(500,'Не удалось подтвердить сохранение. Повторите попытку.');
      setData({...data,draft:result.draft});setDraft(result.draft);attempt.current=null;
    } catch(cause){
      if(request.signal.aborted)return;
      const problem=asClientError(cause,'save');
      if([401,403,404].includes(problem.status)){
        setDraft(null);setData(null);setIndex(0);attempt.current=null;
      }
      setError(problem);
    } finally {
      saving.current=null;
      if(!request.signal.aborted)setBusy(false);
    }
  }

  function reload(){
    setIssue(null);setError(null);setDraft(null);setData(null);setIndex(0);setMode('edit');
    setRetry(previous=>previous+1);
  }

  async function submitIssue(){
    if(!draft||!data||dirty||data.approval||stale||issue?.error?.status===409||saving.current)return;
    const pending=issue?.pending;
    const request=new AbortController();
    saving.current=request;
    setBusy(true);setError(null);setIssue({pending});
    try {
      const base=endpoint.replace(/\/editor$/,'');
      const signal=AbortSignal.any([request.signal,AbortSignal.timeout(30000)]);
      if(!pending){
        const next=await prepareIssue(base,draft,data.original.number,signal);
        if(!request.signal.aborted)setIssue({pending:next});
        return;
      }
      const approval=await confirmIssue(base,pending,signal);
      if(request.signal.aborted)return;
      setData({...data,approval});
      setMode('edit');setIssue(null);
    } catch(cause){
      if(request.signal.aborted)return;
      const problem=asClientError(cause,pending?'save':'open');
      if([401,403,404].includes(problem.status)){
        setDraft(null);setData(null);setIndex(0);attempt.current=null;
        setIssue(null);setError(problem);
      } else setIssue({pending,error:problem});
    } finally {
      saving.current=null;
      if(!request.signal.aborted)setBusy(false);
    }
  }

  return <dialog ref={dialog} className="reviewer-editor ym-hide-content" aria-label="Редактор договора"
    onCancel={event=>{event.preventDefault();if(leaving)setLeaving(false);else exit()}}
    onKeyDown={event=>{
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){
        event.preventDefault();
        if(!leaving)void save();
      }
    }}>
    <header className="re-head">
      <div><h2>Редактор договора</h2>
        {data&&<p>Версия клиента №{data.original.number} · {data.draft.revision&&!sameReviewText(data.draft,data.original)?'Ваша редакция №'+data.draft.revision:'Без сохранённых правок'}</p>}
      </div>
      <button type="button" className="icon-button" disabled={busy} aria-label="Закрыть редактор" onClick={exit}>
        <X size={21} aria-hidden="true"/>
      </button>
    </header>
    {issue?<ReviewConfirmation state={issue} busy={busy} submit={()=>void submitIssue()} back={()=>setIssue(null)} reload={reload}/>
    :leaving?<div role="alert" className="re-notice">
      <h3>Выйти без сохранения?</h3>
      <p>Ваши несохранённые изменения пропадут. Последняя сохранённая редакция останется доступна.</p>
      <div>
        <button type="button" className="button secondary" autoFocus onClick={()=>setLeaving(false)}>Продолжить редактирование</button>
        <button type="button" className="button danger" onClick={()=>close(false)}>Выйти без сохранения</button>
      </div>
    </div>:data&&draft&&section?<>
      <div className="re-controls">
        <div className="re-modes" role="group" aria-label="Режим просмотра">
          {modes.map(([id,label])=><button type="button" key={id} aria-pressed={mode===id} onClick={()=>setMode(id)}>{label}</button>)}
        </div>
        <div className="re-contents">
          <button type="button" aria-label="Предыдущий раздел" disabled={!index} onClick={()=>setIndex(index-1)}><ChevronLeft size={18}/></button>
          <select aria-label="Оглавление" value={section.id} onChange={event=>setIndex(event.target.selectedIndex)}>
            {draft.sections.map((item,i)=><option key={item.id} value={item.id}>
              {i+1} / {draft.sections.length} · {mode==='source'?data.original.sections[i].title:item.title||'Без заголовка'}
              {changed(item,data.original.sections[i])?' · изменён':''}
            </option>)}
          </select>
          <button type="button" aria-label="Следующий раздел" disabled={index===draft.sections.length-1} onClick={()=>setIndex(index+1)}><ChevronRight size={18}/></button>
        </div>
      </div>
      <div className="re-content" key={mode+':'+section.id}>
        {mode==='edit'?<>
          <label>Название договора
            <input maxLength={160} value={draft.title} readOnly={readOnly} autoComplete="off"
              onChange={event=>{setError(null);setDraft({...draft,title:event.target.value})}}/>
          </label>
          {section.id!=='parties'&&<label>Заголовок раздела
            <input maxLength={200} value={section.title} readOnly={readOnly} autoComplete="off"
              onChange={event=>changeSection({title:event.target.value})}/>
          </label>}
          <label className="re-text">Текст раздела
            <textarea maxLength={18000} value={section.content} readOnly={readOnly} autoComplete="off"
              onChange={event=>changeSection({content:event.target.value})}/>
          </label>
        </>:<div className="re-compare" data-split={mode==='compare'}>
          <ReadSection source={data.original} index={index} original other={mode==='compare'?draft:undefined}/>
          {mode==='compare'&&<ReadSection source={draft} index={index} original={false} other={data.original}/>}
        </div>}
      </div>
      {data.approval?<footer className="re-save">
        <div role="status">
          <span><CheckCheck size={17} aria-hidden="true"/>Выдача подтверждена</span>
          <small>Комплект №{data.approval.number} · {data.approval.revision?'Редакция №'+data.approval.revision:'Без правок'} · {dateFormat.format(data.approval.confirmedAt)}</small>
        </div>
      </footer>:stale?<div className="re-conflict">
        <strong role="alert">На сервере уже есть другая редакция</strong>
        <p>Скопируйте свой текст, затем закройте и снова откройте редактор, чтобы увидеть последние изменения.</p>
        <CopyDraft draft={draft}/>
      </div>:<footer className="re-save">
        <div>
          <span role="status" data-dirty={dirty}>
            {busy?'Сохраняем…':dirty?'Есть несохранённые изменения':<>
              <CheckCheck size={16} aria-hidden="true"/>Сохранено · {dateFormat.format(data.draft.updatedAt)}
            </>}
          </span>
          <small>{invalid||'До выдачи правки видны только вам.'}</small>
          <CriterionError error={error}/>
        </div>
        <div className="re-buttons">
          <button type="button" className={'button '+(dirty?'primary':'secondary')} disabled={!dirty||busy||!!invalid}
            onClick={()=>void save()}>
            <Save size={16} aria-hidden="true"/>Сохранить правки
          </button>
          <button type="button" className={'button '+(dirty?'secondary':'primary')} disabled={dirty||busy}
            onClick={()=>void submitIssue()}>Предпросмотр выдачи</button>
        </div>
      </footer>}
    </>:<div className="re-notice">
      {error?<><CriterionError error={error}/>
        <button type="button" className="button secondary" onClick={()=>{setError(null);setRetry(n=>n+1)}}>Повторить загрузку</button>
      </>:<p role="status">Загружаем версию договора…</p>}
    </div>}
  </dialog>;
}

export function ReviewerEditor({endpoint,disabled,onIssued,onClosed}:{endpoint:string;disabled:boolean;onIssued:()=>void;onClosed:()=>void}){
  const [open,setOpen]=useState(false);
  return <>
    <button type="button" className="button primary" disabled={disabled} onClick={()=>setOpen(true)}>
      <FilePenLine size={16} aria-hidden="true"/>Открыть редактор
    </button>
    {open&&<EditorDialog endpoint={endpoint} close={issued=>{setOpen(false);if(issued)onIssued();else onClosed()}}/>}
  </>;
}
