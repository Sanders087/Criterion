'use client';

import {useEffect,useRef,useState} from 'react';
import {AdminConfirmation} from './admin-confirmation';
import {CriterionError} from './criterion-error';
import {useDeliveryEmailLimit} from './delivery-email-limit';
import {asClientError,requestJson,type ApiError} from '../lib/criterion/client-session';
import type {DeliverySummary} from '../lib/criterion/delivery-support';
import './admin-delivery.css';

const commands={
  hold:'Приостановить отправку',
  resume:'Возобновить отправку',
  correct:'Исправить адрес',
  retry_contract:'Повторить отправку Word',
  retry_issue:'Повторить отправку комплекта',
  dismiss_contract:'Письмо с Word принято',
  dismiss_issue:'Письмо с комплектом принято',
} as const;
type Action=keyof typeof commands;
type Props={orderId:string;admin:boolean;busy:boolean;refresh:(message?:string)=>void};
type Mail=NonNullable<DeliverySummary['contract']>;
const actions:Record<string,string>={
  request:'Клиент сообщил об ошибке в адресе',hold:'Отправка приостановлена',resume:'Отправка возобновлена',
  correct:'Адрес доставки исправлен',retry_contract:'Запрошен повтор отправки Word',retry_issue:'Запрошен повтор отправки комплекта',
  dismiss_contract:'Подтверждён приём Word почтовым сервисом',dismiss_issue:'Подтверждён приём комплекта почтовым сервисом',
};
const states:Record<string,string>={
  pending:'В очереди',sending:'Отправляется',failed:'Ошибка отправки',accepted:'Почтовый сервис принял письмо',cancelled:'Отправка отменена',
};
const explanations:Record<string,string>={
  MAIL_PROVIDER_REJECTED:'Почтовый сервис отклонил запрос.',
  MAIL_CONFIG_INVALID:'Проверьте настройки почты.',
  DOCUMENT_INVALID:'Файл не прошёл проверку. Требуется помощь разработчика.',
  RETRY_LIMIT:'Лимит автоматических попыток исчерпан.',
};
const checks:Record<string,string>={
  pending:'Исходный файл сохранён до подтверждения оплаты.',
  matched:'Исходный файл совпал с договором при подтверждении оплаты.',
  changed:'Договор изменился до подтверждения оплаты. Для первого письма сохранена исходная версия.',
  invalid:'Проверить исходный файл не удалось. Требуется помощь разработчика.',
  cancelled:'Проверка исходного файла отменена.',
};
const date=new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Moscow'});
const sensitive=(value:string)=>/[\r\n@]|https?:\/\/|www\.|(?:\d[\s()+-]*){10}/i.test(value);

function MailCard({kind,mail,choose,disabled}:{
  kind:'contract'|'issue';mail:Mail;choose?:(action:Action)=>void;disabled:boolean;
}){
  const first=kind==='contract';
  const warning=mail.uncertain||mail.state==='failed';
  return <article className="delivery-mail" data-warning={warning}>
    <h3>{first?'Договор в Word':'Итоговые Word и PDF'+(mail.number?' · комплект №'+mail.number:'')}</h3>
    <strong>{mail.uncertain?'Нужна сверка с почтовым сервисом':states[mail.state]||'Уточните статус'}</strong>
    <small>Попыток отправки · {mail.attempts}</small>
    {mail.uncertain?<p>Проверьте в кабинете почтового сервиса, принято ли письмо. До сверки есть риск отправить его дважды.</p>
      :mail.error&&mail.state==='failed'&&<p>{explanations[mail.error]||'Проверьте состояние почтового сервиса.'}</p>}
    {choose&&<div className="delivery-controls">
      {mail.uncertain&&mail.canDismiss&&<button type="button" className="button secondary" disabled={disabled}
        onClick={()=>choose(first?'dismiss_contract':'dismiss_issue')}>{first?commands.dismiss_contract:commands.dismiss_issue}</button>}
      {mail.canRetry&&<button type="button" className="button secondary" disabled={disabled}
        onClick={()=>choose(first?'retry_contract':'retry_issue')}>{first?commands.retry_contract:commands.retry_issue}</button>}
    </div>}
  </article>;
}

function DeliveryDialog({action,data,url,busy,close,refresh}:{
  action:Action;data:DeliverySummary;url:string;busy:boolean;close:()=>void;refresh:Props['refresh'];
}){
  const [email,setEmail]=useState('');
  const addressLimit=useDeliveryEmailLimit(email);
  const [reason,setReason]=useState('');
  const [checked,setChecked]=useState(false);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState<ApiError|null>(null);
  const sending=useRef<AbortController|null>(null);
  const requestId=useRef<string|null>(null);
  useEffect(()=>()=>{sending.current?.abort();},[]);
  const text=reason.trim();
  const invalid=sensitive(text);
  const correct=action==='correct';
  const dismiss=action.startsWith('dismiss_');
  const retry=action.startsWith('retry_');
  const mail=action.endsWith('_issue')?data.issue:data.contract;
  const verify=dismiss||(retry&&mail?.uncertain===true);
  const locked=busy||saving;
  const ready=!locked&&!invalid&&text.length>=5&&text.length<=300&&(!correct||(!addressLimit.tooLong&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())))
    &&(!(verify||correct)||checked);
  async function submit(){
    if(!ready||sending.current)return;
    const controller=new AbortController();
    sending.current=controller;
    requestId.current??=crypto.randomUUID();
    setSaving(true);setError(null);
    try{
      const updated=await requestJson<DeliverySummary>(url,{
        method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',signal:controller.signal,
        body:JSON.stringify({version:data.version,requestId:requestId.current,action,reason:text,confirmed:true,
          ...(correct?{email:email.trim()}:{}),...(verify?{providerChecked:true}:{})}),
      },'save');
      if(!controller.signal.aborted)refresh(actions[action]+'.'+(correct&&updated.held?' Проверьте адрес и отдельно возобновите отправку.':''));
    }catch(cause){
      if(controller.signal.aborted)return;
      const failure=asClientError(cause,'save');
      if([401,403,404,409].includes(failure.status)){
        refresh(failure.status===409?failure.message:'Доступ изменился. Обновите страницу.');
      }else setError(failure);
    }finally{
      if(!controller.signal.aborted){sending.current=null;setSaving(false);}
    }
  }

  return <AdminConfirmation title={commands[action]} confirmLabel="Подтвердить действие" onCancel={close}
    pending={saving} disabled={!ready} onConfirm={submit}>
    <div className="delivery-dialog ym-hide-content">
      {action==='hold'&&<p>Новые отправки документов будут приостановлены. Уже переданное почтовому сервису письмо отозвать нельзя.</p>}
      {action==='resume'&&<p>Проверьте адрес получателя. После возобновления письма в очереди могут уйти сразу.</p>}
      {correct&&<>
        <p>Меняйте адрес только по заявке клиента из исходной сессии. Нужен аккаунт с уже подтверждённым новым адресом. Отправка останется на паузе.</p>
        <label>Новый адрес доставки
          <input type="email" autoComplete="off" autoCapitalize="none" spellCheck={false} required className="ym-disable-keys" {...addressLimit.inputProps}
            value={email} disabled={locked} onChange={event=>{requestId.current=null;setChecked(false);setEmail(event.target.value);}}/>
        </label>
        {addressLimit.warning}
      </>}
      {dismiss&&<p>Сервис уже принял письмо. Повторные попытки будут остановлены. Это не подтверждает, что клиент открыл письмо.</p>}
      {retry&&<p>Повторно отправится {action==='retry_issue'?'тот же комплект Word и PDF':'тот же файл Word'}. Оплата и содержимое документов не изменятся.</p>}
      {(verify||correct)&&<label className="staff-check">
        <input type="checkbox" required disabled={locked} checked={checked} onChange={event=>setChecked(event.target.checked)}/>
        {correct?'Я проверил личность клиента, его право на заказ и владение новым почтовым ящиком.':
          dismiss?'Я сверил данные с почтовым сервисом. Письмо принято.':'Я сверил данные с почтовым сервисом. Письмо не принято.'}
      </label>}
      <label>Основание действия
        <textarea value={reason} onChange={event=>{requestId.current=null;setReason(event.target.value);}}
          minLength={5} maxLength={300} rows={3} disabled={locked} required aria-invalid={invalid} aria-describedby="delivery-note"/>
      </label>
      <p id="delivery-note">От 5 до 300 символов. Не указывайте имена, контакты, ссылки, реквизиты или текст договора.</p>
      {invalid&&<p role="alert">Уберите из основания контакты, ссылки, длинные номера и переносы строк.</p>}
      <CriterionError error={error}/>
    </div>
  </AdminConfirmation>;
}

export function AdminDelivery({orderId,admin,busy,refresh}:Props){
  const url='/api/admin/orders/'+encodeURIComponent(orderId)+'/delivery';
  const [data,setData]=useState<DeliverySummary|null>(null);
  const [error,setError]=useState<ApiError|null>(null);
  const [action,setAction]=useState<Action|null>(null);
  useEffect(()=>{
    const controller=new AbortController();
    requestJson<DeliverySummary>(url,{cache:'no-store',signal:controller.signal},'open')
      .then(result=>{if(!controller.signal.aborted)setData(result);})
      .catch(cause=>{if(!controller.signal.aborted)setError(asClientError(cause,'open'));});
    return ()=>controller.abort();
  },[url]);
  const choose=admin?setAction:undefined;
  return <section className="staff-record admin-delivery ym-hide-content" aria-label="Доставка документов">
    <h2>Доставка документов</h2>
    {!data&&!error&&<p role="status">Загружаем состояние доставки…</p>}
    <CriterionError error={error}/>
    {data&&<>
      {data.held&&<p className="delivery-warning" role="status">Отправка документов приостановлена.</p>}
      {data.correctionRequested&&<p className="delivery-warning">Клиент сообщил об ошибке в адресе. До возобновления отправки проверьте заявку.</p>}
      {data.verification&&<p>
        {data.documentRevision!==null&&<strong>Снимок при оформлении. </strong>}
        {checks[data.verification]}
      </p>}
      <div className="delivery-mails">
        {data.contract&&<MailCard kind="contract" mail={data.contract} choose={choose} disabled={busy}/>}
        {data.issue&&<MailCard kind="issue" mail={data.issue} choose={choose} disabled={busy}/>}
      </div>
      {!data.contract&&!data.issue&&<p>Для этого заказа пока нет писем с документами.</p>}
      {admin&&<div className="delivery-controls">
        {data.canHold&&<button type="button" className="button secondary" disabled={busy} onClick={()=>setAction('hold')}>{commands.hold}</button>}
        {data.canCorrect&&<button type="button" className="button secondary" disabled={busy} onClick={()=>setAction('correct')}>{commands.correct}</button>}
        {data.canResume&&<button type="button" className="button secondary" disabled={busy} onClick={()=>setAction('resume')}>{commands.resume}</button>}
      </div>}
      {data.history.length>0&&<details>
        <summary>История доставки</summary>
        <ol className="admin-timeline">
          {data.history.map((item,index)=><li key={index}>
            <strong>{actions[item.action]||'Изменение доставки'}</strong>
            <small>{date.format(item.at)} МСК · {item.action==='request'?'Клиент':'Администратор'}</small>
            {item.reason&&<p>{sensitive(item.reason)?'Основание скрыто из-за возможных персональных данных':item.reason}</p>}
          </li>)}
        </ol>
      </details>}
      {admin&&action&&<DeliveryDialog action={action} data={data} url={url} busy={busy} close={()=>setAction(null)} refresh={refresh}/>}
    </>}
    {(error||(admin&&data))&&<button type="button" className="text-button delivery-refresh" disabled={busy} onClick={()=>refresh()}>Обновить статус доставки</button>}
  </section>;
}
