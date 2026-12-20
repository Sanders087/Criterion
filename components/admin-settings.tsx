'use client';

import {useEffect,useRef,useState} from 'react';
import {CriterionError} from './criterion-error';
import {AdminConfirmation} from './admin-confirmation';
import {asClientError,requestJson,type ApiError} from '../lib/criterion/client-session';
import {PACKAGES,rubles,type PackageAvailability} from '../lib/criterion/packages';
import type {SalesSettings} from '../lib/criterion/admin-settings';
import type {ReviewMarkStatus} from '../lib/criterion/review-mark';

type Configuration={settings:SalesSettings;hasOperator:boolean;markStatus:ReviewMarkStatus;availability:PackageAvailability};
type State={config:Configuration;draft:SalesSettings};
type Role='support'|'operator'|'admin';
type Person={id:string;email:string;verified:boolean;active:boolean;environment:Record<Role,boolean>;assigned:Record<Role,boolean>};
type People={staff:Person[];hasMore:boolean;canDelegateAdmin:boolean};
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
  const [selected,setSelected]=useState<Person|null>(null),[notice,setNotice]=useState('');
  const assigning=useRef(false);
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
    if(assigning.current)return;
    assigning.current=true;
    setBusy(true);setError(null);setNotice('');
    try {
      await put('/api/admin/roles',{accountId:person.id,role,enabled:!person.assigned[role],
        ...(role==='admin'?{expectedEnabled:person.assigned.admin}:{})});
      setNotice('Права сотрудника обновлены.');onChange();
    } catch (cause) {setError(asClientError(cause,'save'));}
    finally {assigning.current=false;setBusy(false);setSelected(null);setResult(null);setRevision(n=>n+1);}
  }
  return <section className="staff-card"><h2>Сотрудники</h2>
    <p>Найдите аккаунт по полному email или ID, затем выберите нужные права.</p>
    <form className="staff-filters" onSubmit={e=>{e.preventDefault();setError(null);setQuery(input.trim());setPage(0);setRevision(n=>n+1);}}>
      <label>Email или ID аккаунта<input value={input} maxLength={254} onChange={e=>setInput(e.target.value)}/></label>
      <button className="button secondary">Найти</button>
      {query&&<button type="button" className="text-button" onClick={()=>{setInput('');setQuery('');setPage(0);setError(null);}}>Все сотрудники</button>}
    </form>
    <CriterionError error={error}/>
    {notice&&<p role="status">{notice}</p>}
    {!data&&!error&&<p role="status">Загружаем сотрудников…</p>}
    {data?.staff.length===0&&<p>{query?'Аккаунт не найден.':'Сотрудники пока не назначены.'}</p>}
    {data?.staff.map(person=><article key={person.id} className="staff-record">
      <h3>{person.email}</h3><small>{person.id}</small>
      {!person.verified&&<p>Email ещё не подтверждён.</p>}
      {person.active===false&&<p>Аккаунт заблокирован или находится в архиве.</p>}
      {person.environment.admin?<p>Администратор · доступ задан в Amvera</p>:<>
        <label className="staff-check"><input type="checkbox" checked={Boolean(person.assigned.admin)}
          disabled={busy||!data.canDelegateAdmin||(!person.assigned.admin&&(!person.verified||person.active===false))}
          onChange={()=>setSelected(person)}/>Администратор</label>
        {!data.canDelegateAdmin&&<p>Эту роль может менять администратор, назначенный в Amvera.</p>}
      </>}
      {(person.environment.admin||person.assigned.admin)?<p>Есть полный доступ к поддержке и исполнению заказов.</p>:roles.map(([role,label])=>{
        const fixed=person.environment[role];
        return <label className="staff-check" key={role}><input type="checkbox" checked={fixed||person.assigned[role]}
          disabled={fixed||busy||((!person.verified||person.active===false)&&!person.assigned[role])} onChange={()=>assign(person,role)}/>{label}{fixed?' · задано в Amvera':''}</label>;
      })}
    </article>)}
    {selected&&<AdminConfirmation title={selected.assigned.admin?'Отозвать права администратора':'Назначить администратором'}
      confirmLabel={selected.assigned.admin?'Отозвать права':'Назначить администратором'} pending={busy}
      onCancel={()=>setSelected(null)} onConfirm={()=>assign(selected,'admin')}>
      <p><strong>{selected.email}</strong></p><p>{selected.assigned.admin
        ?'Полный доступ к панели будет отозван. Отдельно назначенные права поддержки и исполнения сохранятся.'
        :'Сотрудник получит доступ к аккаунтам, платежам, заказам, настройкам и журналу действий.'}</p>
    </AdminConfirmation>}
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
  async function refreshReadiness() {
    try {
      const config=await requestJson<Configuration>('/api/admin/settings',{cache:'no-store'},'open');
      setState(current=>current?{...current,config}:{config,draft:config.settings});
      setError(null);
    } catch(cause){setError(asClientError(cause,'open'));}
  }
  const draft=state?.draft;
  const markReady=state?.config.markStatus==='ready';
  const markRequired=draft?.videoEnabled||draft?.consultationEnabled;
  return <><header className="staff-heading"><h1>Пакеты и команда</h1></header>
    <section className="staff-card"><h2>Условия продажи</h2>
      <CriterionError error={error}/>
      {error&&<button className="text-button" onClick={()=>{setPreview(false);setRevision(n=>n+1);}}>Загрузить действующие условия</button>}
      {!state&&!error&&<p role="status">Загружаем настройки…</p>}
      {state&&draft&&<><p>{draft.version?'Опубликована версия '+draft.version:'Действуют настройки из переменных запуска'}. Изменения применяются к новым заказам.</p>
        <div role="status">
          <p><strong>Печать и подпись</strong> · {markReady?'PNG проверен':state.config.markStatus==='missing'?'изображение не настроено':'ошибка проверки PNG'}</p>
          {!markReady&&<p>Продажа видеоразбора и консультации приостановлена. Добавьте прозрачный PNG в секрет запуска <code>CRITERION_<wbr/>REVIEW_<wbr/>MARK_<wbr/>BASE64</code> и перезапустите приложение. Для тестовых заказов используется образец.</p>}
        </div>
        {!markReady&&<button type="button" className="text-button" disabled={busy} onClick={refreshReadiness}>Проверить ещё раз</button>}
        <fieldset disabled={busy}><legend>Дополнительные пакеты</legend>
          <label className="staff-check"><input type="checkbox" disabled={!markReady&&!draft.videoEnabled} checked={draft.videoEnabled} onChange={e=>update({videoEnabled:e.target.checked})}/>Договор с видеоразбором</label>
          <label className="staff-check"><input type="checkbox" disabled={!markReady&&!draft.consultationEnabled} checked={draft.consultationEnabled} onChange={e=>update({consultationEnabled:e.target.checked})}/>Договор с консультацией</label>
          {terms.map(([key,label])=><label key={key} className="staff-field">{label}<textarea maxLength={3000} rows={3} value={draft[key]} onChange={e=>update({[key]:e.target.value})}/></label>)}
        </fieldset>
        {!state.config.hasOperator&&<p>Для дополнительных пакетов нужен подтверждённый аккаунт Андрея с правом исполнения. Укажите его ID в CRITERION_REVIEWER_ID на сервере.</p>}
        <button className="button secondary" disabled={busy} onClick={()=>setPreview(true)}>Предпросмотр</button>
        {preview&&<section aria-label="Предпросмотр условий"><h3>Что увидит покупатель</h3>{PACKAGES.map(p=>{
          const extra=p.signature?[draft.signatureTerms,p.video?draft.videoTerms:draft.consultationTerms]:[];
          const enabled=p.id==='contract'||(markReady&&state.config.hasOperator&&extra.every(t=>t.trim())&&(p.video?draft.videoEnabled:draft.consultationEnabled));
          return <article key={p.id}><h4>{p.name} · {rubles(p.amount)}</h4><p>{enabled?'Доступен для покупки':'Продажа закрыта'}</p>
            <ul>{[...state.config.availability.contract.terms,...extra.filter(t=>t.trim())].map((t,i)=><li key={i}>{t}</li>)}</ul></article>;
        })}<button className="button primary" disabled={busy||(!markReady&&markRequired)||JSON.stringify(draft)===JSON.stringify(state.config.settings)} onClick={publish}>Опубликовать изменения</button></section>}
        {notice&&<p role="status">{notice}</p>}</>}
    </section><StaffList onChange={refreshReadiness}/></>;
}
