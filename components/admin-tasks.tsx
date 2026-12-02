'use client';
import { useEffect, useState } from 'react';
import { ApiError, asClientError, requestJson } from '../lib/criterion/client-session';
import type { TaskDetail, TaskFilter, TaskPage, TaskStep } from '../lib/criterion/admin-tasks';
import type { ServiceOrder } from '../lib/criterion/packages';
import { CriterionError } from './criterion-error';

const labels: Record<TaskStep,string> = {
  signature:'Выдать подписанный PDF', video:'Выдать видео', offer:'Предложить время',
  reschedule:'Предложить новое время', waiting:'Ждём ответа клиента', scheduled:'Встреча запланирована',
  finish:'Подтвердить проведение встречи', done:'Исполнено', refunded:'Оплата возвращена',
};
const eventNames: Record<string,string> = {
  signature:'Выдан подписанный PDF', video:'Выдана ссылка на видео', offer:'Предложено время встречи',
  accept:'Клиент подтвердил время', complete:'Подтверждено проведение консультации',
};
const dateFormat = new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short'});

function elapsed(timestamp: number, asOf: number) {
  const minutes = Math.max(0,Math.floor((asOf-timestamp)/60000));
  if (minutes < 60) return minutes+' мин.';
  if (minutes < 1440) return Math.floor(minutes/60)+' ч.';
  return Math.floor(minutes/1440)+' дн.';
}

function requestQueue(stage: TaskFilter, q: string, page: number, signal: AbortSignal) {
  if (q) return requestJson<TaskPage>('/api/admin/tasks',{
    method:'POST', cache:'no-store', signal, headers:{'Content-Type':'application/json'},
    body:JSON.stringify({stage,q,page}),
  },'open');
  return requestJson<TaskPage>('/api/admin/tasks?'+new URLSearchParams({stage,page:String(page)}),{cache:'no-store',signal},'open');
}

function Pager({page,hasMore,move,label}:{page:number;hasMore:boolean;move:(page:number)=>void;label:string}) {
  if (page === 1 && !hasMore) return null;
  return <nav className="admin-pagination" aria-label={label}>
    <button className="button secondary" disabled={page===1} onClick={()=>move(page-1)}>Назад</button>
    <span>Страница {page}</span>
    <button className="button secondary" disabled={!hasMore} onClick={()=>move(page+1)}>Далее</button>
  </nav>;
}

function FulfillmentEditor({order,documentAvailable,changed}:{order:ServiceOrder;documentAvailable:boolean;changed:()=>void}) {
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState<ApiError|null>(null);
  const [now,setNow] = useState(()=>Date.now());
  useEffect(()=>{
    if (order.consultationStatus!=='scheduled' || !order.consultationAt) return;
    const timer=setInterval(()=>setNow(Date.now()),30000);
    return ()=>clearInterval(timer);
  },[order.consultationStatus,order.consultationAt]);
  const endpoint = '/api/service-orders/'+encodeURIComponent(order.id);
  async function run(action:()=>Promise<unknown>) {
    setBusy(true);setError(null);
    try { await action();changed(); }
    catch (e) { setError(asClientError(e,'save')); }
    finally { setBusy(false); }
  }
  function update(data:object) {
    return run(()=>requestJson(endpoint,{method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...data,version:order.version})},'save'));
  }
  if (!order.paid) return <p>Оплата возвращена. Выдача материалов закрыта.</p>;
  const canFinish = order.consultationStatus==='scheduled' && order.consultationAt &&
    Date.parse(order.consultationAt)+order.snapshot.consultationMinutes*60000<=now;
  return <section className="order-panel" aria-label="Исполнение заказа">
    <CriterionError error={error} onDismiss={()=>setError(null)}/>
    <h3>Подписанный договор</h3>
    {documentAvailable ? <a className="button secondary" href={endpoint+'/document'}>Скачать договор Word</a> : <p>Исходный договор удалён.</p>}
    {order.signatureReady&&<a className="text-button" href={endpoint+'/signature'}>Скачать выданный PDF</a>}
    <label>{order.signatureReady?'Заменить подписанный PDF':'Выдать подписанный PDF'} · до 5 МБ
      <input type="file" accept="application/pdf" disabled={busy} onChange={e=>{
        const file=e.target.files?.[0]; e.target.value='';
        if(file) void run(async()=>{
          if(file.size>5*1024*1024) throw new ApiError(400,'PDF должен быть не больше 5 МБ.','VALIDATION_ERROR','save');
          await requestJson(endpoint+'/signature',{method:'PUT',headers:{'Content-Type':'application/pdf','X-Order-Version':String(order.version)},body:file},'save');
        });
      }}/>
    </label>
    {order.snapshot.video&&<form onSubmit={e=>{
      e.preventDefault(); const data=new FormData(e.currentTarget); void update({action:'video',url:data.get('url')});
    }}>
      <label>Персональная ссылка на видео<input type="url" name="url" placeholder="https://" defaultValue={order.videoUrl||''} required disabled={busy}/></label>
      <button className="button primary" disabled={busy}>{order.videoUrl?'Обновить ссылку':'Выдать видео'}</button>
    </form>}
    {order.snapshot.consultationMinutes>0&&<div>
      <h3>Консультация</h3>
      {order.consultationAt&&order.timezone&&<p>
        {new Intl.DateTimeFormat('ru-RU',{timeZone:order.timezone,dateStyle:'long',timeStyle:'short'}).format(new Date(order.consultationAt))} · {order.timezone}
      </p>}
      {order.consultationStatus!=='completed'&&<form onSubmit={e=>{
        e.preventDefault(); const data=new FormData(e.currentTarget);
        void update({action:'offer',at:data.get('at'),timezone:data.get('tz'),url:data.get('url')});
      }}>
        <label>Дата и время с часовым поясом<input name="at" placeholder="2027-01-15T15:00:00+03:00" required disabled={busy}/></label>
        <label>Часовой пояс IANA<input name="tz" defaultValue={order.timezone||'Europe/Moscow'} required disabled={busy}/></label>
        <label>Ссылка на встречу<input name="url" type="url" placeholder="https://" defaultValue={order.meetingUrl||''} required disabled={busy}/></label>
        <button className="button secondary" disabled={busy}>Предложить время</button>
      </form>}
      {order.consultationStatus==='scheduled'&&<button className="button primary" disabled={busy||!canFinish}
        onClick={()=>void update({action:'complete'})}>Подтвердить проведение консультации</button>}
      {order.consultationStatus==='completed'&&<p>Консультация состоялась.</p>}
    </div>}
  </section>;
}

type ReadResult<T> = {key:string;data?:T;error?:ApiError};

function TaskCard({id,refresh,close,changed}:{id:string;refresh:number;close:()=>void;changed:()=>void}) {
  const [page,setPage]=useState(1);
  const [result,setResult]=useState<ReadResult<TaskDetail>|null>(null);
  const key=id+':'+page+':'+refresh;
  useEffect(()=>{
    const request=new AbortController();
    requestJson<TaskDetail>('/api/admin/tasks/'+encodeURIComponent(id)+'?page='+page,{cache:'no-store',signal:request.signal},'open')
      .then(data=>{if(!request.signal.aborted)setResult({key,data});})
      .catch(e=>{if(!request.signal.aborted)setResult({key,error:asClientError(e,'open')});});
    return ()=>request.abort();
  },[id,key,page]);
  const current=result?.key===key?result:null;
  return <section className="order-panel" aria-label="Карточка задачи">
    <button className="button secondary" onClick={close}>К очереди</button>
    {!current&&<p role="status">Загружаем задачу…</p>}
    {current?.error&&<CriterionError error={current.error}/>}
    {current?.data&&<>
      <h2>{current.data.order.snapshot.name}</h2><p>Заказ {id}</p>
      <details><summary>Условия на момент покупки</summary>{current.data.order.snapshot.terms.map((t,i)=><p key={i}>{t}</p>)}</details>
      <FulfillmentEditor key={current.data.order.version} order={current.data.order} documentAvailable={current.data.documentAvailable}
        changed={()=>{setPage(1);changed();}}/>
      <h3>История исполнения</h3>
      {current.data.history.length===0 ? <p>Действий по заказу пока нет.</p> :
        <ol>{current.data.history.map(event=><li key={event.id}>
          {dateFormat.format(event.at)} · {eventNames[event.action]||'Изменение заказа'} · {event.actorName}
        </li>)}</ol>}
      <Pager label="Страницы истории" page={page} hasMore={current.data.hasMore} move={setPage}/>
    </>}
  </section>;
}

export function AdminTasks() {
  const [filter,setFilter]=useState<TaskFilter>('active');
  const [search,setSearch]=useState(''),[input,setInput]=useState('');
  const [page,setPage]=useState(1),[refresh,setRefresh]=useState(0);
  const [selected,setSelected]=useState<string|null>(null);
  const [result,setResult]=useState<ReadResult<TaskPage>|null>(null);
  const key=JSON.stringify([filter,search,page,refresh]);
  useEffect(()=>{
    const request=new AbortController();
    requestQueue(filter,search,page,request.signal)
      .then(data=>{if(!request.signal.aborted)setResult({key,data});})
      .catch(e=>{if(!request.signal.aborted)setResult({key,error:asClientError(e,'open')});});
    return ()=>request.abort();
  },[filter,search,page,key]);
  const current=result?.key===key?result:null;
  if(selected) return <div className="service-admin"><TaskCard key={selected} id={selected} refresh={refresh}
    changed={()=>setRefresh(v=>v+1)} close={()=>setSelected(null)}/></div>;
  return <section className="service-admin" aria-label="Очередь исполнения">
    <form className="admin-filters" onSubmit={e=>{e.preventDefault();setSearch(input.trim());setPage(1);}}>
      <label>Поиск по email клиента или номеру заказа<input type="search" value={input} maxLength={254} onChange={e=>setInput(e.target.value)}/></label>
      <label>Этап исполнения<select value={filter} onChange={e=>{setFilter(e.target.value as TaskFilter);setPage(1);}}>
        <option value="active">В работе</option>{Object.entries(labels).map(([v,text])=><option key={v} value={v}>{text}</option>)}
        <option value="all">Все заказы с услугами</option>
      </select></label>
      <button className="button primary" type="submit">Найти</button>
      <button className="button secondary" type="button" onClick={()=>setRefresh(v=>v+1)}>Обновить очередь</button>
    </form>
    {!current&&<p role="status">Загружаем очередь…</p>}
    {current?.error&&<CriterionError error={current.error}/>}
    {current?.data&&<>
      {current.data.items.length===0&&<p>По выбранным условиям задач нет.</p>}
      {current.data.items.map(task=><article className="order-panel" key={task.id}>
        <h3>{task.title}</h3>
        <p><strong>{labels[task.step]}</strong> · {task.packageName}</p>
        <p>{task.email} · {['done','refunded'].includes(task.step)?'Оплачен '+dateFormat.format(task.paidAt):'С оплаты прошло '+elapsed(task.paidAt,current.data!.asOf)}</p>
        <button className="button secondary" onClick={()=>setSelected(task.id)}>Открыть задачу</button>
      </article>)}
      <Pager label="Страницы очереди" page={page} hasMore={current.data.hasMore} move={setPage}/>
    </>}
  </section>;
}
