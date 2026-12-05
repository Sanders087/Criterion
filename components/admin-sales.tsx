'use client';

import {useEffect,useState} from 'react';
import {CriterionError} from './criterion-error';
import {ApiError,asClientError,requestJson} from '../lib/criterion/client-session';
import type {StaffAccount,StaffEvent,StaffOrder,StaffOrderDetail,StaffPage} from '../lib/criterion/admin-sales';
import {rubles} from '../lib/criterion/packages';
import {AdminTestOrder} from './admin-test-order';

type View = 'orders'|'payments'|'users';
const statusNames:Record<string,string> = {
  INITIALIZING:'Создаётся платёж', INIT_OUTCOME_UNKNOWN:'Уточняется результат', INIT_FAILED:'Платёж не создан',
  NEW:'Ссылка создана', FORM_SHOWED:'Открыта форма оплаты', PREAUTHORIZING:'Предавторизация',
  AUTHORIZING:'Авторизация', '3DS_CHECKING':'Проверка 3-D Secure', '3DS_CHECKED':'Проверка 3-D Secure пройдена',
  AUTHORIZED:'Средства авторизованы', CONFIRMING:'Ожидает подтверждения', CONFIRMED:'Оплачен',
  AUTH_FAIL:'Ошибка авторизации', REJECTED:'Отклонён', CANCELED:'Отменён', REVERSED:'Авторизация отменена',
  DEADLINE_EXPIRED:'Срок оплаты истёк', PARTIAL_REFUNDED:'Частичный возврат', REFUNDED:'Полный возврат',
};
const fulfillmentNames:Record<string,string> = {
  unpaid:'Ожидает оплаты', refunded:'Закрыт после возврата', check_access:'Проверить выдачу доступа',
  signature:'Ожидает подписанного PDF', video:'Ожидает видео', pending:'Предложить время',
  offered:'Ожидает ответа клиента', scheduled:'Консультация назначена', completed:'Консультация проведена',complete:'Исполнен',
};
const actionNames:Record<string,string> = {
  created:'Заказ создан', signature:'Выдан подписанный PDF', video:'Выдано видео',
  'test_order.created':'Создан тестовый заказ','test_order.confirmed':'Подтверждена тестовая оплата','test_order.canceled':'Отменена тестовая оплата',
  offer:'Предложено время консультации', accept:'Клиент подтвердил время', complete:'Консультация проведена',
  'payment.reconcile_requested':'Запрошена сверка с банком','payment.reconcile_checked':'Сверка с банком завершена',
  'payment.reconcile_failed':'Сверка с банком завершилась ошибкой',
};
const accessNames:Record<string,string> = {paid:'Открыт',legacy:'Открыт по прежним условиям',unpaid:'Закрыт до оплаты',refunded:'Закрыт после возврата'};
const dt=new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Moscow'});
const when=(ms:number)=>Number.isFinite(ms)?dt.format(ms)+' МСК':'Дата не указана';
function eventName(event:StaffEvent) {
  return event.kind==='bank' ? 'Статус банка · '+(statusNames[event.action]||event.action) : actionNames[event.action]||event.action;
}

type Load<T> = {url:string; data?:T; error?:ApiError};
function useStaffData<T>(url:string, revision:number, query='') {
  const [result,setResult]=useState<Load<T>>();
  const key=JSON.stringify([url,revision,query]);
  useEffect(()=>{
    let active=true;
    const controller=new AbortController();
    const search:RequestInit=query?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query})}:{};
    requestJson<T>(url,{...search,cache:'no-store',signal:controller.signal},'open')
      .then(data=>{if(active)setResult({url:key,data})})
      .catch(cause=>{if(active)setResult({url:key,error:asClientError(cause,'open')})});
    return ()=>{active=false;controller.abort()};
  },[url,key,query]);
  return result?.url===key ? result : undefined;
}

function Pages({page,hasNext,onPage}:{page:number;hasNext:boolean;onPage:(page:number)=>void}) {
  if(page===1&&!hasNext)return null;
  return <nav className="admin-pagination" aria-label="Страницы результатов">
    <button className="button secondary" disabled={page<=1} onClick={()=>onPage(page-1)}>Назад</button>
    <span>Страница {page}</span>
    <button className="button secondary" disabled={!hasNext} onClick={()=>onPage(page+1)}>Далее</button>
  </nav>;
}

function orderStatus(order:StaffOrder) {
  if(order.isTest&&order.status==='NEW')return 'Ожидает теста';
  if(order.isTest&&order.status==='CONFIRMED')return 'Подтверждено в тесте';
  return statusNames[order.status]||order.status;
}

function OrderCard({id,onBack,admin,accountId}:{id:string;onBack:()=>void;admin:boolean;accountId:string}) {
  const [revision,setRevision]=useState(0);
  const load=useStaffData<StaffOrderDetail>('/api/admin/orders/'+encodeURIComponent(id),revision);
  const order=load?.data;
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [error,setError]=useState<ApiError|null>(null);
  async function simulate(action:'confirm'|'cancel') {
    if(busy||!admin||!order?.isTest||order.status!=='NEW')return;
    setBusy(true);setError(null);setMessage('');
    try {
      await requestJson('/api/admin/test-orders/'+encodeURIComponent(id),{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action}),
      },'save');
      setMessage(action==='confirm'?'Тестовая оплата подтверждена. Договор открыт клиенту.':'Тестовая оплата отменена.');
    } catch (cause) {setError(asClientError(cause,'save'));}
    finally {setBusy(false);setRevision(n=>n+1);}
  }
  async function reconcile() {
    setBusy(true);setError(null);setMessage('');
    try {
      await requestJson('/api/admin/orders/'+encodeURIComponent(id)+'/reconcile',{method:'POST'},'payment_status');
      setMessage('Сверка выполнена. Данные заказа обновлены.');
    } catch (cause) {setError(asClientError(cause,'payment_status'));}
    finally {setBusy(false);setRevision(n=>n+1);}
  }
  return <section className="admin-detail" aria-label="Карточка заказа">
    <button className="button secondary" onClick={onBack}>К списку</button>
    {load?.error&&<CriterionError error={load.error}/>}
    {!load&&<p role="status">Загружаем заказ…</p>}
    {error&&<CriterionError error={error}/>}
    {message&&<p role="status">{message}</p>}
    {order&&<>
      <header className="admin-head"><div><h1>{order.packageName}</h1>{order.isTest&&<p>Тестовый заказ · расчёт без списания денег</p>}</div></header>
      <dl className="admin-facts">
        <dt>Заказ</dt><dd>{order.id}</dd><dt>Клиент</dt><dd>{order.email??'Аккаунт удалён'}</dd>
        {!order.isTest&&<><dt>Платёж банка</dt><dd>{order.paymentId??'Номер пока не получен'}</dd></>}
        <dt>{order.isTest?'Условная сумма':'Сумма заказа'}</dt><dd>{rubles(order.amount)}</dd><dt>Оплата</dt><dd>{orderStatus(order)}</dd>
        <dt>Доступ к договору</dt><dd>{order.access ? accessNames[order.access]||order.access : 'Договор удалён'}</dd>
        <dt>Исполнение</dt><dd>{fulfillmentNames[order.fulfillment]||order.fulfillment}</dd>
        {!order.isTest&&<><dt>Последняя сверка</dt><dd>{order.checkedAt ? when(order.checkedAt) : 'Ещё не проводилась'}</dd></>}
      </dl>
      {!!order.isTest&&<section aria-label="Управление тестовым заказом">
        {order.access&&order.owner===accountId&&<a className="button secondary" href={'/?document='+encodeURIComponent(order.documentId)}>Открыть в личном кабинете</a>}
        {order.owner!==accountId&&order.access&&<p>Клиент может открыть этот тестовый договор в разделе «Мои документы» своего аккаунта.</p>}
        {admin&&order.status==='NEW'&&<div className="admin-toolbar">
          <button type="button" className="button primary" disabled={busy} onClick={()=>simulate('confirm')}>Подтвердить тестовую оплату</button>
          <button type="button" className="button secondary" disabled={busy} onClick={()=>simulate('cancel')}>Отменить тестовую оплату</button>
        </div>}
      </section>}
      {order.canReconcile&&<button className="button secondary" disabled={busy} onClick={reconcile}>{busy?'Идёт сверка…':'Сверить с банком'}</button>}
      <h3>Состав и условия при покупке</h3>
      <ul>{[...order.contents,...order.terms].map((line,i)=><li key={i}>{line}</li>)}</ul>
      {(order.requiresSignature||order.requiresVideo||order.requiresConsultation)&&<><h3>Результаты</h3>
        <ul>{order.requiresSignature&&<li>Подписанный PDF · {order.hasSignature?'загружен':'ожидается'}</li>}
        {order.requiresVideo&&<li>Видео · {order.hasVideo?'добавлено':'ожидается'}</li>}
        {order.requiresConsultation&&<li>Консультация · {fulfillmentNames[order.consultationStatus]||order.consultationStatus}
          {order.consultationAt&&' · '+when(Date.parse(order.consultationAt))}</li>}</ul></>}
      <h3>История заказа</h3><ol className="admin-timeline">{order.events.map((event,i)=><li key={i}>
        <strong>{eventName(event)}</strong>{event.amount!==null&&' · '+rubles(event.amount)}
        <small>{when(event.at)}{event.actor&&' · '+event.actor}</small>
      </li>)}</ol>
    </>}
  </section>;
}

type SalesProps={view:View;admin:boolean;accountId:string};
function SalesView({view,admin,accountId}:SalesProps) {
  const [input,setInput]=useState('');
  const [query,setQuery]=useState('');
  const [page,setPage]=useState(1);
  const [status,setStatus]=useState('');
  const [mode,setMode]=useState('');
  const [revision,setRevision]=useState(0);
  const [customer,setCustomer]=useState<StaffAccount|null>(null);
  const [orderId,setOrderId]=useState<string|null>(null);
  const users=view==='users'&&!customer;
  const params=new URLSearchParams({page:String(page)});
  if(view==='payments')params.set('mode','bank');
  else if(view==='orders'&&mode)params.set('mode',mode);
  if(!users&&status)params.set('status',status);
  if(customer)params.set('owner',customer.id);
  const load=useStaffData<StaffPage<StaffAccount|StaffOrder>>('/api/admin/'+(users?'users':'orders')+'?'+params,revision,query);
  function openCustomer(user:StaffAccount|null) {
    setCustomer(user);setInput('');setQuery('');setPage(1);setStatus('');
  }
  if(orderId)return <OrderCard key={orderId} id={orderId} admin={admin} accountId={accountId} onBack={()=>{setOrderId(null);setRevision(n=>n+1)}}/>;
  const data=load?.data;
  return <section className="admin-sales">
    <header className="admin-head"><h1>{view==='orders'?'Заказы':view==='payments'?'Платежи':'Пользователи'}</h1></header>
    {view==='orders'&&admin&&<AdminTestOrder onCreated={setOrderId}/>}
    {customer&&<><button className="button secondary" onClick={()=>openCustomer(null)}>К пользователям</button>
      <h2>{customer.email}</h2><dl className="admin-facts"><dt>ID аккаунта</dt><dd>{customer.id}</dd>
      <dt>Создан</dt><dd>{when(customer.createdAt)}</dd><dt>Почта подтверждена</dt><dd>{customer.verifiedAt?when(customer.verifiedAt):'Нет'}</dd></dl><h3>Покупки клиента</h3></>}
    <form className="admin-toolbar" onSubmit={event=>{event.preventDefault();setPage(1);setQuery(input.trim());setRevision(n=>n+1)}}>
      <label>{users?'Поиск пользователя':'Поиск заказа'}
        <input type="search" maxLength={200} value={input} placeholder={users?'Email или ID аккаунта':'Email, номер заказа или платежа'} onChange={e=>setInput(e.target.value)}/>
      </label>
      {view==='orders'&&<label>Вид заказа<select value={mode} onChange={event=>{setMode(event.target.value);setPage(1)}}>
        <option value="">Все</option><option value="bank">Обычные</option><option value="test">Тестовые</option>
      </select></label>}
      {!users&&<label>Состояние оплаты<select value={status} onChange={e=>{setStatus(e.target.value);setPage(1)}}>
        <option value="">Все</option><option value="attention">Требуют проверки</option><option value="paid">Оплачены</option>
        <option value="refunded">Возвраты</option><option value="closed">Закрытые попытки</option>
        <option value="NEW">Ссылка создана</option><option value="INIT_OUTCOME_UNKNOWN">Результат уточняется</option>
      </select></label>}
      <button className="button secondary" type="submit">Найти</button>
    </form>
    {load?.error&&<CriterionError error={load.error}/>}
    {!load&&<p role="status">Загружаем…</p>}
    {data&&!data.items.length&&<p role="status">{users?'Пользователи не найдены.':'Заказы не найдены.'}</p>}
    {data&&data.items.length>0&&<div className="admin-table-wrap">
      {users?<table className="admin-table"><thead><tr><th>Клиент</th><th>Почта</th><th>Регистрация</th></tr></thead>
        <tbody>{(data.items as StaffAccount[]).map(user=><tr key={user.id}>
          <td><button className="text-button" onClick={()=>openCustomer(user)}>{user.email}</button></td>
          <td>{user.verifiedAt?'Подтверждена':'Ожидает подтверждения'}</td><td>{when(user.createdAt)}</td>
        </tr>)}</tbody></table>
      :<table className="admin-table"><thead><tr><th>Заказ</th><th>Клиент</th><th>Сумма</th><th>Оплата</th><th>{view==='payments'?'Платёж банка':'Исполнение'}</th></tr></thead>
        <tbody>{(data.items as StaffOrder[]).map(order=><tr key={order.id}>
          <td><button className="text-button" onClick={()=>setOrderId(order.id)}>{order.packageName}</button>{!!order.isTest&&<small>Тестовый заказ</small>}<small>{when(order.createdAt)}</small></td>
          <td>{order.email??'Аккаунт удалён'}</td><td>{order.isTest?'Без списания':rubles(order.amount)}</td><td>{orderStatus(order)}</td>
          <td>{view==='payments'?(order.paymentId??'—'):(fulfillmentNames[order.fulfillment]||order.fulfillment)}</td>
        </tr>)}</tbody></table>}
    </div>}
    {data&&<Pages page={page} hasNext={data.hasNext} onPage={setPage}/>}
  </section>;
}
export function AdminSales(props:SalesProps) { return <SalesView key={props.view} {...props}/>; }
