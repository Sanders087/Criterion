'use client';

import {useEffect,useRef,useState} from 'react';
import {Calculator,History,RefreshCw} from 'lucide-react';
import {requestJson,asClientError,type ApiError} from '../lib/criterion/client-session';
import {CriterionError} from './criterion-error';
import './admin-retention.css';

const endpoint='/api/admin/retention';
const fields=[
  ['guestHours','Гостевые черновики','hour','С создания неоплаченного черновика',8760],
  ['contractYears','Оплаченные договоры','year','С оплаты, для проверенной редакции — с выдачи',100],
  ['chatYears','Переписка','year','С отправки каждого сообщения',100],
  ['videoDays','Видеоразборы','day','Только для отчёта о хранении. Доступ к видео действует 90 дней с публикации.',36500],
  ['attachmentDays','Вложения Андрея','day','С отправки файла в чате',36500],
  ['orderDays','Метаданные заказов','day','С создания заказа',36500],
  ['backupDays','Копии до миграций','day','По дате изменения файла копии',36500],
] as const;
type Key=typeof fields[number][0];
type Policy=Record<Key,number|null>;
type Draft=Record<Key,string>;
type Revision={version:number;at:number|null;author:string;policy:Policy};
const categories={
  guests:'Гостевые черновики',contracts:'Оплаченные договоры',issues:'Выданные редакции',
  messages:'Сообщения',videos:'Видеоразборы',attachments:'Вложения Андрея',
  orders:'Метаданные заказов',deliveries:'Очереди отправки',uploads:'Незавершённые загрузки',
  backups:'Копии до миграций',
};
type Row={key:keyof typeof categories;total:number;bytes:number;due:number|null;dueBytes:number|null;unknown:number};
type Report={asOf:number;rows:Row[];backupsAvailable:boolean};
type Data={current:Revision;history:Revision[];report:Report};
type Action='load'|'preview'|'save';

const date=(time:number)=>new Date(time).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'medium',timeStyle:'short'})+' МСК';
const count=(n:number)=>n.toLocaleString('ru-RU');
const plurals=new Intl.PluralRules('ru-RU');
function durationLabel(unit:typeof fields[number][2],n:number){
  const words={hour:['час','часа','часов'],year:['год','года','лет'],day:['день','дня','дней']};
  const form=plurals.select(n);
  return words[unit][form==='one'?0:form==='few'?1:2];
}
function size(bytes:number){
  const units=['Б','КиБ','МиБ','ГиБ','ТиБ'];
  const unit=Math.min(units.length-1,Math.floor(Math.log(Math.max(1,bytes))/Math.log(1024)));
  return (bytes/(1024**unit)).toLocaleString('ru-RU',{maximumFractionDigits:1})+' '+units[unit];
}
function draftOf(policy:Policy):Draft{
  return Object.fromEntries(fields.map(([key])=>[key,String(policy[key]??'')])) as Draft;
}
function revisionInfo(revision:Revision){
  return revision.at===null?'Исходные настройки':revision.author+' · '+date(revision.at);
}

function ReportTable({report}:{report:Report}){
  return <>
    <table className="admin-table retention-table" aria-label="Объём данных по категориям">
      <thead><tr><th scope="col">Категория</th><th scope="col">Всего</th>
        <th scope="col">Достигли срока</th><th scope="col">Вне расчёта</th></tr></thead>
      <tbody>{report.rows.map(row=>{
        const unavailable=row.key==='backups'&&!report.backupsAvailable;
        return <tr key={row.key} data-category={row.key}>
          <th scope="row">{categories[row.key]}</th>
          <td><span>Всего</span>{unavailable?'—':<>{count(row.total)}<small>{size(row.bytes)}</small></>}</td>
          <td><span>Достигли срока</span>{unavailable||row.due===null?'—':<>
            <strong>{count(row.due)}</strong>{row.dueBytes!==null&&<small>{size(row.dueBytes)}</small>}</>}</td>
          <td><span>Вне расчёта</span>{unavailable?'—':count(row.unknown)}</td>
        </tr>;
      })}</tbody>
    </table>
    <div className="retention-notes">
      {!report.backupsAvailable&&<p>Сведения о копиях до миграций недоступны.</p>}
      <p>Показаны число записей и примерный объём содержимого. Для внешних видео учитываются только ссылки. Прочерк означает, что срок не задан или данные недоступны.</p>
      <p>Вне расчёта остаются записи без точной даты и защищённые черновики, например при незавершённой оплате.</p>
    </div>
  </>;
}

export function AdminRetention(){
  const [data,setData]=useState<Data|null>(null);
  const [draft,setDraft]=useState<Draft|null>(null);
  const [preview,setPreview]=useState<Report|null>(null);
  const [busy,setBusy]=useState<Action|null>('load');
  const [error,setError]=useState<ApiError|null>(null);
  const [notice,setNotice]=useState('');
  const [reload,setReload]=useState(0);
  const active=useRef<AbortController|null>(null);
  const reportHeading=useRef<HTMLHeadingElement>(null);
  const settings=useRef<HTMLHeadingElement>(null);
  const problem=useRef<HTMLDivElement>(null);

  useEffect(()=>{
    const controller=new AbortController();
    active.current=controller;
    requestJson<Data>(endpoint,{cache:'no-store',signal:controller.signal},'open')
      .then(result=>{
        if(controller.signal.aborted)return;
        setData(result);
        setDraft(draftOf(result.current.policy));
      })
      .catch(cause=>{if(!controller.signal.aborted)setError(asClientError(cause,'open'));})
      .finally(()=>{if(!controller.signal.aborted){active.current=null;setBusy(null);}});
    return ()=>{active.current?.abort();active.current=null;};
  },[reload]);

  useEffect(()=>{
    if(error)problem.current?.focus();
    else if(preview)reportHeading.current?.focus();
    else if(notice)settings.current?.focus();
  },[preview,notice,error]);

  const conflicts=error?.status===409;
  const locked=!!busy||conflicts;
  const changed=!!draft&&!!data&&fields.some(([key])=>
    (draft[key]===''?null:Number(draft[key]))!==data.current.policy[key]);
  function reset(){
    if(data)setDraft(draftOf(data.current.policy));
    setPreview(null);setError(null);setNotice('');
  }
  function refresh(){
    if(active.current)return;
    reset();setData(null);setDraft(null);setBusy('load');setReload(x=>x+1);
  }
  async function submit(action:'preview'|'save'){
    if(!draft||!data||!changed||locked||active.current||(action==='save'&&!preview))return;
    const controller=new AbortController();
    active.current=controller;
    setError(null);setBusy(action);setNotice('');
    const version=data.current.version;
    const policy=Object.fromEntries(fields.map(([key])=>[key,draft[key]===''?null:Number(draft[key])]));
    try{
      const result=await requestJson<Data>(endpoint,{
        method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',signal:controller.signal,
        body:JSON.stringify({action,policy,version}),
      },'save');
      if(controller.signal.aborted)return;
      if(action==='preview'){
        setPreview(result.report);
      }else{
        setData(result);setDraft(draftOf(result.current.policy));setPreview(null);
        setNotice('Версия '+result.current.version+' сохранена. Данные и права доступа не изменились.');
      }
    }catch(cause){
      if(controller.signal.aborted)return;
      const failure=asClientError(cause,'save');
      if(failure.status===401||failure.status===403){setData(null);setDraft(null);}
      setError(failure);
      setPreview(null);
    }finally{
      if(!controller.signal.aborted){active.current=null;setBusy(null);}
    }
  }

  return <section className="retention" aria-label="Управление сроками хранения">
    <header className="admin-head">
      <div><h1>Сроки хранения</h1>
        <p>Сроки используются только для отчёта. Изменения не запускают удаление данных и не влияют на доступ клиентов или цены.</p></div>
      {data&&!changed&&<button className="button secondary" onClick={refresh} disabled={locked}>
        <RefreshCw size={16} aria-hidden="true"/>Обновить отчёт</button>}
    </header>
    {busy==='load'&&<p role="status">Загружаем настройки и отчёт…</p>}
    {!data&&error&&<><CriterionError error={error}/><button className="button secondary" onClick={refresh}>Повторить</button></>}
    {data&&draft&&<>
      <section className="staff-card">
        <div className="retention-meta" data-policy-version={data.current.version}>
          <h2 tabIndex={-1} ref={settings}>Версия {data.current.version}</h2><p>{revisionInfo(data.current)}</p>
        </div>
        {notice&&<p role="status">{notice}</p>}
        <form onSubmit={event=>{event.preventDefault();void submit('preview');}}>
          {[fields.slice(0,4),fields.slice(4)].map((group,i)=><fieldset key={i} disabled={locked}>
            <legend>{i?'Дополнительные сроки':'Основные сроки'}</legend>
            {!!i&&<p>Оставьте поле пустым, если срок пока не установлен.</p>}
            <div className="retention-fields">
              {group.map(([key,label,unit,hint,max])=><div key={key}>
                <label htmlFor={'retention-'+key}>{label}</label>
                <div className="retention-input">
                  <input id={'retention-'+key} name={key} type="number" inputMode="numeric"
                    min={1} max={max} step={1} required={!i} aria-describedby={'retention-hint-'+key}
                    value={draft[key]} onChange={event=>{
                      setDraft({...draft,[key]:event.target.value});setPreview(null);setNotice('');setError(null);
                    }}/>
                  <span>{durationLabel(unit,Number(draft[key]))}</span>
                </div>
                <small id={'retention-hint-'+key}>{hint}. От 1 до {count(max)} {durationLabel(unit,max)}.</small>
              </div>)}
            </div>
          </fieldset>)}
          <div className="retention-actions">
            <button type="submit" className={'button '+(preview?'secondary':'primary')} disabled={locked||!changed}>
              <Calculator size={17} aria-hidden="true"/>{busy==='preview'?'Считаем…':'Рассчитать изменения'}
            </button>
            {changed&&!conflicts&&<button type="button" className="button secondary" onClick={reset} disabled={locked}>Отменить изменения</button>}
          </div>
        </form>
        {error&&<div ref={problem} tabIndex={-1}><CriterionError error={error}/></div>}
        {conflicts&&<button className="button secondary" onClick={refresh}>Загрузить текущую версию</button>}
      </section>
      <section className="staff-card" aria-label="Предварительный отчёт">
        <h2 tabIndex={-1} ref={reportHeading}>Предварительный отчёт</h2>
        <p className="retention-report-caption">{preview?'По новым срокам · ещё не сохранено':'По версии '+data.current.version} · {date((preview??data.report).asOf)}</p>
        <ReportTable report={preview??data.report}/>
        {preview&&<div className="retention-actions">
          <button type="button" className="button primary" disabled={locked}
            onClick={()=>void submit('save')}>{busy==='save'?'Сохраняем…':'Сохранить версию'}</button>
          <button type="button" className="button secondary" disabled={locked}
            onClick={()=>settings.current?.focus()}>Вернуться к срокам</button>
        </div>}
      </section>
      <details className="staff-card retention-history">
        <summary><History aria-hidden="true" size={17}/>История версий</summary>
        {[data.current,...data.history.filter(item=>item.version!==data.current.version)].map(item=>
          <details className="staff-record" key={item.version}>
            <summary>Версия {item.version} · {revisionInfo(item)}</summary>
            <dl>{fields.map(([key,label,unit])=><div key={key}>
              <dt>{label}</dt><dd>{item.policy[key]===null?'Не задан':count(item.policy[key])+' '+durationLabel(unit,item.policy[key])}</dd>
            </div>)}</dl>
          </details>)}
      </details>
    </>}
  </section>;
}
