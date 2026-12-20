'use client';

import {useEffect,useRef,useState} from 'react';
import {AdminConfirmation} from './admin-confirmation';
import {CriterionError} from './criterion-error';
import {asClientError,requestJson,type ApiError} from '../lib/criterion/client-session';
import './admin-refund-access.css';

const names={
  contract:'Договор и правки',
  review:'Проверка и подписанные документы',
  video:'Видеоразбор',
  consultation:'Консультация',
};
const descriptions={
  contract:'Основной файл Word и редактирование договора',
  review:'Проверка Андреем, итоговые Word и PDF, вложения Андрея в чате',
  video:'Просмотр, скачивание видео и доступ к ранее выданной ссылке в Criterion',
  consultation:'Запись на консультацию и доступ к встрече',
};
type Service=keyof typeof names;
type Decision={version:number;at:number;author:string;reason:string;revoked:Service[]};
type Access={orderId:string;version:number;pending:boolean;included:Service[];revoked:Service[];history:Decision[]};
type Props={orderId:string;busy:boolean;refresh:(message?:string)=>void};
const date=new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium',timeStyle:'short',timeZone:'Europe/Moscow'});
const serviceList=(list:Service[])=>list.map(key=>names[key]).join(', ');
const containsContact=(value:string)=>/[\r\n@]|https?:\/\/|www\.|(?:\d[\s()+-]*){10,}/i.test(value);

function Outcome({kept,withdrawn}:{kept:Service[];withdrawn:Service[]}){
  return <dl className="refund-outcome">
    <div><dt>Доступные услуги после сверки</dt><dd>{serviceList(kept)||'Ни одной услуги'}</dd></div>
    <div><dt>Закрытые услуги</dt><dd>{serviceList(withdrawn)||'Нет'}</dd></div>
  </dl>;
}

export function AdminRefundAccess({orderId,busy,refresh}:Props){
  const url='/api/admin/orders/'+encodeURIComponent(orderId)+'/refund-access';
  const [data,setData]=useState<Access|null>(null);
  const [error,setError]=useState<ApiError|null>(null);
  const [extra,setExtra]=useState<Service[]>([]);
  const [reason,setReason]=useState('');
  const [confirm,setConfirm]=useState(false);
  const [saving,setSaving]=useState(false);
  const requestId=useRef<string|null>(null);
  const sending=useRef<AbortController|null>(null);

  useEffect(()=>{
    const controller=new AbortController();
    requestJson<Access>(url,{cache:'no-store',signal:controller.signal},'open')
      .then(result=>{if(!controller.signal.aborted)setData(result);})
      .catch(cause=>{if(!controller.signal.aborted)setError(asClientError(cause,'open'));});
    return ()=>{controller.abort();sending.current?.abort();};
  },[url]);

  const revoked=data?.included.filter(service=>data.revoked.includes(service)||extra.includes(service))??[];
  const kept=data?.included.filter(service=>!revoked.includes(service))??[];
  const text=reason.trim();
  const invalid=containsContact(text);
  const stale=error?.status===409;
  const locked=busy||saving||stale;
  const ready=data?.pending&&kept.length>0&&text.length>=5&&text.length<=500&&!invalid&&!locked;

  async function save(){
    if(!data||!confirm||!ready||sending.current)return;
    const controller=new AbortController();
    sending.current=controller;
    setSaving(true);setError(null);
    requestId.current??=crypto.randomUUID();
    try{
      await requestJson<Access>(url,{
        method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',signal:controller.signal,
        body:JSON.stringify({version:data.version,requestId:requestId.current,revoked,reason:text,confirmed:true}),
      },'save');
      if(!controller.signal.aborted)refresh('Права доступа обновлены.');
    }catch(cause){
      if(controller.signal.aborted)return;
      const failure=asClientError(cause,'save');
      if(failure.status===401||failure.status===403){setData(null);setReason('');}
      setError(failure);
    }finally{
      if(!controller.signal.aborted){sending.current=null;setSaving(false);setConfirm(false);}
    }
  }

  return <section className="refund-access staff-record" aria-label="Сверка частичного возврата">
    <h2>{data&&!data.pending?'Сверка завершена':'Сверка частичного возврата'}</h2>
    {!data&&!error&&<p role="status">Загружаем права доступа…</p>}
    {data?.pending&&<>
      <p>Платные результаты временно закрыты. История заказа и чат доступны. Сверьте состав услуг с решением о возврате.</p>
      <fieldset disabled={locked}>
        <legend>За какие услуги вернули деньги?</legend>
        <p>Отметьте услуги, которые нужно закрыть. Если цена снизилась без изменения состава пакета, оставьте выбор без изменений.</p>
        <div className="refund-services">
          {data.included.map(service=>{
            const fixed=data.revoked.includes(service);
            return <label key={service}>
              <input type="checkbox" name={service} aria-label={names[service]} disabled={fixed}
                checked={revoked.includes(service)} onChange={event=>{
                  requestId.current=null;
                  setExtra(event.target.checked?[...extra,service]:extra.filter(item=>item!==service));
                }}/>
              <span>{names[service]}<small>{descriptions[service]}</small>
                {fixed&&<small>Закрыто при предыдущей сверке</small>}</span>
            </label>;
          })}
        </div>
      </fieldset>
    </>}
    {data&&<Outcome kept={kept} withdrawn={revoked}/>}
    {data?.pending&&<>
      {!kept.length&&<p role="alert">При частичном возврате должна остаться хотя бы одна услуга.</p>}
      <label htmlFor="refund-reason">Основание решения</label>
      <textarea id="refund-reason" value={reason} onChange={event=>{requestId.current=null;setReason(event.target.value);}}
        rows={3} minLength={5} maxLength={500} required disabled={locked} aria-invalid={invalid}
        aria-describedby="refund-note" placeholder="Например, клиент отказался от видеоразбора до записи"/>
      <p id="refund-note">От 5 до 500 символов. Не указывайте ФИО, контакты, реквизиты или текст договора.</p>
      {invalid&&<p role="alert">Уберите адреса, ссылки и длинные номера из основания.</p>}
      <p>Изменятся только права доступа. Деньги через эту форму не возвращаются.</p>
      <button type="button" className="button primary" disabled={!ready} onClick={()=>setConfirm(true)}>Проверить решение</button>
    </>}
    <CriterionError error={error}/>
    {error&&<button type="button" className="button secondary" disabled={saving||busy} onClick={()=>refresh()}>Обновить заказ</button>}
    {data&&data.history.length>0&&<details>
      <summary>История сверок</summary>
      {data.history.map(entry=><article key={entry.version} className="staff-record">
        <strong>Версия {entry.version} · {date.format(entry.at)} МСК</strong>
        <p>Автор · {entry.author}</p>
        <p>{entry.revoked.length?'Закрытые услуги · '+serviceList(entry.revoked):'Состав услуг сохранён'}</p>
        <p>Основание · {containsContact(entry.reason)?'Скрыто из-за возможных персональных данных':entry.reason}</p>
      </article>)}
    </details>}
    {confirm&&data?.pending&&<AdminConfirmation title="Подтвердить изменение доступа"
      pending={saving} disabled={!ready} confirmLabel="Подтвердить сверку" onCancel={()=>setConfirm(false)} onConfirm={save}>
      <Outcome kept={kept} withdrawn={revoked}/>
      <p>Основание · {text}</p>
      <p>Чат и история сохранятся. Банковской операции не будет. Снова открыть закрытые услуги через эту форму нельзя.</p>
    </AdminConfirmation>}
  </section>;
}
