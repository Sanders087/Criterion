'use client';

import {useEffect, useRef, useState} from 'react';
import {ArrowRight, Check, ChevronDown, FilePenLine, LoaderCircle, X} from 'lucide-react';
import type {Contract, Section} from '../lib/criterion/domain';
import {logClientError, signInPath, type ApiError} from '../lib/criterion/client-session';
import './revision-preview.css';

type Preview = NonNullable<Contract['pendingRevision']>;
type Change = Preview['changes'][number];
type Props = {
  documentId:string;
  preview:Preview;
  sections:Section[];
  busy:boolean;
  error:ApiError|null;
  onConfirm:(acceptedIds:string[])=>void;
};

// The server supplies offsets in the original UTF-16 string. Each excerpt uses
// that same unmodified source, even after a neighbouring proposal is selected.
function Excerpt({change, source}:{change:Change; source:string}) {
  const end=change.start+change.before.length;
  const from=Math.max(source.lastIndexOf('\n',change.start-1)+1,change.start-160);
  const to=Math.min(source.indexOf('\n',end)===-1?source.length:source.indexOf('\n',end),end+160);
  const prefix=source.slice(from,change.start);
  const number=change.point && (from===0 || source[from-1]==='\n') ? /^\s*\d+(?:\.\d+)*[.)]\s+/.exec(prefix) : null;
  return <p className="revision-excerpt">
    {from>0&&source[from-1]!=='\n'?'…':''}{number ? prefix.slice(number[0].length) : prefix}
    <span className="revision-sr">Было </span><del>{change.before}</del>
    <ArrowRight size={14} aria-hidden="true"/>
    <span className="revision-sr">Предложено </span><ins>{change.after}</ins>
    {source.slice(end,to)}{to<source.length&&source[to]!=='\n'?'…':''}
  </p>;
}

export function RevisionPreview({documentId,preview,sections,busy,error,onConfirm}:Props) {
  const dialog=useRef<HTMLDialogElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  const [open,setOpen]=useState(true);
  const [choices,setChoices]=useState<Map<string,boolean>>(()=>new Map());
  const {changes}=preview;
  const accepted=changes.filter(item=>choices.get(item.id)).map(item=>item.id);
  const remaining=changes.length-choices.size;
  const blocked=error && [402,403,404,409].includes(error.status);
  const disabled=busy||Boolean(blocked);

  useEffect(()=>{
    const element=dialog.current;
    if (!element) return;
    if (!open) {
      trigger.current?.focus();
      return;
    }
    element.showModal();
    return ()=>element.close();
  },[open]);

  useEffect(()=>{
    if(!open||!error)return;
    logClientError(error);
    dialog.current?.querySelector('.revision-error')?.scrollIntoView({block:'nearest',behavior:'instant'});
  },[open,error]);

  function choose(id:string, keep:boolean) {
    setChoices(current=>{
      const updated=new Map(current);
      if (current.get(id)===keep) updated.delete(id);
      else updated.set(id,keep);
      return updated;
    });
  }
  function chooseAll(keep:boolean) {
    setChoices(new Map(changes.map(item=>[item.id,keep])));
  }

  return <>
    <div className="revision-notice">
      <FilePenLine size={20} aria-hidden="true"/>
      <p>Правки ожидают вашего решения. В договоре пока исходный текст.</p>
      <button ref={trigger} type="button" className="button secondary" onClick={()=>setOpen(true)} disabled={busy}>Просмотреть правки</button>
    </div>
    <dialog ref={dialog} className="revision-preview ym-hide-content" aria-label="Предпросмотр правок"
      onCancel={e=>{e.preventDefault();if(!busy)setOpen(false)}}>
      <div className="revision-heading">
        <h2>Предпросмотр правок</h2>
        <button type="button" className="text-button" disabled={busy} onClick={()=>setOpen(false)}><ChevronDown size={16}/>Свернуть</button>
      </div>
      <div className="revision-tools">
        <span aria-live="polite" aria-atomic="true">{remaining?'Осталось выбрать '+remaining+' из '+changes.length:'Выбрано '+accepted.length+' из '+changes.length}</span>
        <button type="button" className="text-button" disabled={disabled} onClick={()=>chooseAll(true)}>Принять все</button>
        <button type="button" className="text-button" disabled={disabled} onClick={()=>chooseAll(false)}>Отклонить все</button>
      </div>
      <div className="revision-list">
        <details className="revision-request"><summary>Ваш запрос</summary><p>{preview.text}</p></details>
        {changes.some(item=>item.after==='<…>')&&<p className="revision-blank-note">Знак «&lt;…&gt;» оставит в договоре пропуск для заполнения.</p>}
        {changes.map(change=>{
          const section=sections.find(s=>s.id===change.sectionId);
          const choice=choices.get(change.id);
          return <article className="revision-change" key={change.id} data-change-id={change.id}
            data-point={change.point} data-choice={choice===undefined?'undecided':choice?'accepted':'rejected'}>
            <h3>{change.point&&<span>Пункт {change.point}</span>}{section?.title}</h3>
            <Excerpt change={change} source={section?.content??''}/>
            <div className="revision-decisions">
              <button type="button" className="revision-accept" disabled={disabled} aria-pressed={choice===true} onClick={()=>choose(change.id,true)}><Check size={15}/>Принять</button>
              <button type="button" className="revision-reject" disabled={disabled} aria-pressed={choice===false} onClick={()=>choose(change.id,false)}><X size={15}/>Отклонить</button>
            </div>
          </article>;
        })}
      </div>
      {error&&<div className="revision-error" role="alert">
        {error.message}
        {error.status===401&&<a className="text-button" target="_blank" rel="noopener noreferrer" href={signInPath('/?document='+documentId)}>Войти в аккаунт</a>}
        {blocked&&<button type="button" className="text-button" disabled={busy} onClick={()=>location.reload()}>Открыть актуальную версию</button>}
      </div>}
      <div className="revision-footer">
        <p>{remaining?'Примите или отклоните каждую правку.':accepted.length?'Выбранные правки сохранятся в одной версии.':'Договор останется без изменений.'}</p>
        <button type="button" className="button primary revision-apply"
          disabled={disabled||remaining>0} onClick={()=>onConfirm(accepted)}>
          {busy?<><LoaderCircle size={16} className="spin"/>Сохраняем…</>:!remaining&&!accepted.length?'Подтвердить отказ':'Применить выбранные ('+accepted.length+')'}
        </button>
      </div>
    </dialog>
  </>;
}
