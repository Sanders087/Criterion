'use client';
import {useId,useRef,useState,type FormEvent} from 'react';
import {CirclePause,Mail} from 'lucide-react';
import {asClientError,requestJson,type ApiError} from '../lib/criterion/client-session';
import {CriterionError} from './criterion-error';
import {useDeliveryEmailLimit} from './delivery-email-limit';
import './delivery-correction.css';

type Props={documentId:string;orderId?:string;held?:boolean;busy:boolean};
type Result={held:true;orderId:string};

export function DeliveryCorrection({documentId,orderId,held,busy}:Props){
  const panelId=useId(), warningId=useId();
  const [editing,setEditing]=useState(false);
  const [email,setEmail]=useState('');
  const addressLimit=useDeliveryEmailLimit(email,warningId);
  const [confirmed,setConfirmed]=useState(false);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState<ApiError|null>(null);
  const [submitted,setSubmitted]=useState<string|null>(null);
  const sending=useRef(false);
  const requestId=useRef<string|null>(null);
  const reference=submitted??orderId;
  const paused=held||!!submitted;
  const disabled=busy||saving;
  function reset(){
    setEditing(false);
    setEmail('');
    setConfirmed(false);
    setError(null);
    requestId.current=null;
  }
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(disabled||sending.current||!confirmed||!email.trim()||addressLimit.tooLong)return;
    sending.current=true;
    setSaving(true);
    setError(null);
    try {
      // Retry an uncertain submission with the same key. Never persist either address in the browser.
      requestId.current??=crypto.randomUUID();
      const result=await requestJson<Result>('/api/documents/'+encodeURIComponent(documentId)+'/delivery',{
        method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',
        body:JSON.stringify({requestId:requestId.current,email:email.trim(),confirmed:true}),
      },'save',value=>{
        const reply=value as Result|null;
        return reply?.held===true&&typeof reply.orderId==='string'&&!!reply.orderId&&(!orderId||reply.orderId===orderId);
      });
      setSubmitted(result.orderId);
      reset();
    } catch (cause) {
      setError(asClientError(cause,'save'));
    } finally {sending.current=false;setSaving(false);}
  }
  return <aside className="delivery-correction ym-hide-content" aria-label="Доставка договора">
    <div className="delivery-heading">
      <strong>{paused?<CirclePause size={18} aria-hidden="true"/>:<Mail size={18} aria-hidden="true"/>}
        {paused?'Отправка приостановлена':'Доставка договора'}</strong>
      <button type="button" className="text-button" id="guest-delivery" aria-expanded={editing}
        aria-controls={panelId} disabled={disabled} onClick={()=>editing?reset():setEditing(true)}>
        {editing?'Закрыть':paused?'Указать другой адрес':'Ошибка в адресе'}
      </button>
    </div>
    {paused&&<div role="status" className="delivery-next">
      <p>Письма по заказу и привязка к кабинету приостановлены до проверки. Уже отправленное письмо отозвать нельзя.</p>
      {reference&&<p>Номер заказа <bdi dir="ltr">{reference}</bdi></p>}
      <ol>
        <li>В другом браузере откройте <a href="/auth" target="_blank" rel="noopener noreferrer">страницу входа</a>. Нажмите «Войти без пароля», укажите верный адрес и перейдите по одноразовой ссылке из письма.</li>
        <li>Сообщите поддержке номер заказа и верный адрес. Не пересылайте ссылку для входа или сам договор.</li>
      </ol>
    </div>}
    <div id={panelId} hidden={!editing}>
      {editing&&<form onSubmit={submit}>
        <p id={warningId}>Пока поддержка проверяет адрес, мы остановим отправку договора и привязку заказа к кабинету. Платёж не отменится. Уже отправленное письмо отозвать нельзя.</p>
        <label className="receipt-email">Верный адрес электронной почты
          <input type="email" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false}
            className="ym-disable-keys" value={email} required disabled={disabled}
            {...addressLimit.inputProps} placeholder="name@example.ru" onChange={event=>{
              setEmail(event.target.value);setConfirmed(false);setError(null);requestId.current=null;
            }}/>
        </label>
        {addressLimit.warning}
        <label className="delivery-consent">
          <input type="checkbox" checked={confirmed} required disabled={disabled}
            onChange={event=>setConfirmed(event.target.checked)}/>
          Я проверил адрес и прошу приостановить отправку до проверки.
        </label>
        <CriterionError error={error}/>
        <button type="submit" className="button primary" disabled={disabled||!email.trim()||addressLimit.tooLong||!confirmed}>
          {saving?'Отправляем запрос…':paused?'Обновить запрос':'Приостановить отправку'}
        </button>
      </form>}
    </div>
  </aside>;
}
