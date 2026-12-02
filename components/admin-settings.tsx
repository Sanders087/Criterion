'use client';

import {useEffect,useState} from 'react';
import {CriterionError} from './criterion-error';
import {asClientError,requestJson,type ApiError} from '../lib/criterion/client-session';
import {PACKAGES,rubles,type PackageAvailability} from '../lib/criterion/packages';
import type {SalesSettings} from '../lib/criterion/admin-settings';

type Configuration={settings:SalesSettings;hasOperator:boolean;availability:PackageAvailability};
type State={config:Configuration;draft:SalesSettings};
type Role='support'|'operator';
type Person={id:string;email:string;verified:boolean;environment:Record<Role|'admin',boolean>;assigned:Record<Role,boolean>};
type People={staff:Person[];hasMore:boolean};
const terms=[
  ['signatureTerms','Условия предоставления подписи'],
  ['videoTerms','Условия подготовки видеоразбора'],
  ['consultationTerms','Условия консультации'],
] as const;
const roles=[['support','Поддержка'],['operator','Исполнение заказов']] as const;

function put<T>(url:string,body:unknown) {
  return requestJson<T>(url,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},'save');
}

function StaffList({onChange}:{onChange:()=>void}) {
  const [input,setInput]=useState(''),[query,setQuery]=useState(''),[page,setPage]=useState(0);
  const [revision,setRevision]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState<ApiError|null>(null);
  const [result,setResult]=useState<{key:string;people:People}|null>(null);
  const key=page+'|'+query;
  const data=result?.key===key?result.people:undefined;
  useEffect(()=>{
    const controller=new AbortController();
    const url=query?'/api/admin/roles':'/api/admin/roles?page='+page;
    const init:RequestInit=query?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({account:query})}:{};
    requestJson<People>(url,{...init,cache:'no-store',signal:controller.signal},'open')
      .then(people=>{if(!controller.signal.aborted)setResult({key,people});})
      .catch(cause=>{if(!controller.signal.aborted)setError(asClientError(cause,'open'));});
    return ()=>controller.abort();
  },[key,page,query,revision]);
  async function assign(person:Person,role:Role) {
    setBusy(true);setError(null);
    try {
      await put('/api/admin/roles',{accountId:person.id,role,enabled:!person.assigned[role]});
      setResult(null);setRevision(n=>n+1);onChange();
    } catch (cause) {setError(asClientError(cause,'save'));}
    finally {setBusy(false);}
  }
  return <section className="staff-card"><h2>Сотрудники</h2>
    <p>Найдите существующий аккаунт по полному email или ID. Администраторов назначают через переменную CRITERION_ADMIN_IDS.</p>
    <form className="staff-filters" onSubmit={e=>{e.preventDefault();setError(null);setQuery(input.trim());setPage(0);setRevision(n=>n+1);}}>
      <label>Email или ID аккаунта<input value={input} maxLength={254} onChange={e=>setInput(e.target.value)}/></label>
      <button className="button secondary">Найти</button>
      {query&&<button type="button" className="text-button" onClick={()=>{setInput('');setQuery('');setPage(0);setError(null);}}>Все сотрудники</button>}
    </form>
    <CriterionError error={error}/>
    {!data&&!error&&<p role="status">Загружаем сотрудников…</p>}
    {data?.staff.length===0&&<p>{query?'Аккаунт не найден.':'Сотрудники пока не назначены.'}</p>}
    {data?.staff.map(person=><article key={person.id} className="staff-record">
      <h3>{person.email}</h3><small>{person.id}</small>
      {!person.verified&&<p>Email ещё не подтверждён.</p>}
      {person.environment.admin?<p>Администратор · доступ задан в Amvera</p>:roles.map(([role,label])=>{
        const fixed=person.environment[role];
        return <label className="staff-check" key={role}><input type="checkbox" checked={fixed||person.assigned[role]}
          disabled={fixed||busy||(!person.verified&&!person.assigned[role])} onChange={()=>assign(person,role)}/>{label}{fixed?' · задано в Amvera':''}</label>;
      })}
    </article>)}
    {data&&(page>0||data.hasMore)&&<div className="staff-filters"><button className="button secondary" disabled={!page||busy} onClick={()=>setPage(n=>n-1)}>Назад</button>
      <span>Страница {page+1}</span><button className="button secondary" disabled={!data.hasMore||busy} onClick={()=>setPage(n=>n+1)}>Далее</button></div>}
  </section>;
}

export function AdminSettings() {
  const [state,setState]=useState<State|null>(null),[revision,setRevision]=useState(0),[error,setError]=useState<ApiError|null>(null);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[preview,setPreview]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    requestJson<Configuration>('/api/admin/settings',{cache:'no-store',signal:controller.signal},'open')
      .then(config=>{if(!controller.signal.aborted){setState({config,draft:config.settings});setError(null);}})
      .catch(cause=>{if(!controller.signal.aborted)setError(asClientError(cause,'open'));});
    return ()=>controller.abort();
  },[revision]);
  function update(patch:Partial<SalesSettings>) {
    setState(current=>current&&({...current,draft:{...current.draft,...patch}}));
    setNotice('');setPreview(false);
  }
  async function publish(){
    if(!state||!preview||busy)return;
    setError(null);setBusy(true);
    try {
      const config=await put<Configuration>('/api/admin/settings',state.draft);
      setState({config,draft:config.settings});setPreview(false);setNotice('Настройки опубликованы.');
    } catch (cause) {setError(asClientError(cause,'save'));}
    finally {setBusy(false);}
  }
  async function refreshOperator() {
    try {
      const config=await requestJson<Configuration>('/api/admin/settings',{cache:'no-store'},'open');
      setState(current=>current?{...current,config:{...current.config,hasOperator:config.hasOperator}}:{config,draft:config.settings});
    } catch(cause){setError(asClientError(cause,'open'));}
  }
  const draft=state?.draft;
  return <><header className="staff-heading"><h1>Пакеты и команда</h1></header>
    <section className="staff-card"><h2>Условия продажи</h2>
      <CriterionError error={error}/>
      {error&&<button className="text-button" onClick={()=>{setPreview(false);setRevision(n=>n+1);}}>Загрузить действующие условия</button>}
      {!state&&!error&&<p role="status">Загружаем настройки…</p>}
      {state&&draft&&<><p>{draft.version?'Опубликована версия '+draft.version:'Действуют настройки из переменных запуска'}. Изменения применяются к новым заказам.</p>
        <fieldset disabled={busy}><legend>Дополнительные пакеты</legend>
          <label className="staff-check"><input type="checkbox" checked={draft.videoEnabled} onChange={e=>update({videoEnabled:e.target.checked})}/>Договор с видеоразбором</label>
          <label className="staff-check"><input type="checkbox" checked={draft.consultationEnabled} onChange={e=>update({consultationEnabled:e.target.checked})}/>Договор с консультацией</label>
          {terms.map(([key,label])=><label key={key} className="staff-field">{label}<textarea maxLength={3000} rows={3} value={draft[key]} onChange={e=>update({[key]:e.target.value})}/></label>)}
        </fieldset>
        {!state.config.hasOperator&&<p>Для открытия дополнительных пакетов назначьте исполнителя в разделе «Сотрудники».</p>}
        <button className="button secondary" disabled={busy} onClick={()=>setPreview(true)}>Предпросмотр</button>
        {preview&&<section aria-label="Предпросмотр условий"><h3>Что увидит покупатель</h3>{PACKAGES.map(p=>{
          const extra=p.signature?[draft.signatureTerms,p.video?draft.videoTerms:draft.consultationTerms]:[];
          const enabled=p.id==='contract'||(state.config.hasOperator&&extra.every(t=>t.trim())&&(p.video?draft.videoEnabled:draft.consultationEnabled));
          return <article key={p.id}><h4>{p.name} · {rubles(p.amount)}</h4><p>{enabled?'Доступен для покупки':'Продажа закрыта'}</p>
            <ul>{[...state.config.availability.contract.terms,...extra.filter(t=>t.trim())].map((t,i)=><li key={i}>{t}</li>)}</ul></article>;
        })}<button className="button primary" disabled={busy||JSON.stringify(draft)===JSON.stringify(state.config.settings)} onClick={publish}>Опубликовать изменения</button></section>}
        {notice&&<p role="status">{notice}</p>}</>}
    </section><StaffList onChange={refreshOperator}/></>;
}
