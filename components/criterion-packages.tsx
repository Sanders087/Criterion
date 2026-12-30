'use client';
import {uncertainPayment} from '../lib/criterion/client-session';
import {DraftPreview} from './draft-preview';
import {useDeliveryEmailLimit} from './delivery-email-limit';
import {resultAccess} from './order-access';
import {OrderVideo} from './order-video';
import {ConsultationTime,consultationMethods,missedConsultation} from './consultation-schedule';
import {ReviewResults,hasReviewResults} from './review-results';
import {useId,useState} from 'react';
import {useVisibleField} from './use-visible-field';
import {fields,type Contract} from '../lib/criterion/domain';
import {PACKAGES,PACKAGE_INTRO,packageContents,packageById,rubles,type PackageAvailability,type PackageId,type ServiceOrder} from '../lib/criterion/packages';

export function PackageCards({availability,selected,onSelect,disabled=false,testOrder=false}:{availability?:PackageAvailability;selected?:PackageId|null;onSelect?:(id:PackageId)=>void;disabled?:boolean;testOrder?:boolean}){
 return <div data-guide="packages" className="package-grid">{PACKAGES.map(p=><article key={p.id} className={`package-card ${selected===p.id?'is-selected':''}`}>
  <h3>{p.name}</h3><div className="package-price">{rubles(p.amount)}</div><p className="package-purpose">{p.purpose}</p>
  <dl className="package-matrix"><div><dt>Договор под вашу ситуацию</dt><dd>Да</dd></div><div><dt>Подпись Андрея Витько</dt><dd>{p.signature?'Да':'Нет'}</dd></div><div><dt>Персональный видеоразбор</dt><dd>{p.video?'Да':'Нет'}</dd></div><div><dt>Консультация, 60 минут</dt><dd>{p.consultationMinutes?'Да':'Нет'}</dd></div></dl>
  <details><summary>Подробнее о пакете</summary><p className="package-author">Андрей Витько, автор юридической методологии</p>{p.description.map(t=><p key={t}>{t}</p>)}<p>{p.id==='contract'?'Что входит:':'Дополнительно к базовому пакету:'}</p><ul>{p.extras.map(t=><li key={t}>{t}</li>)}</ul></details>
  {!testOrder&&availability&&!availability[p.id].available&&<p className="package-unavailable">Скоро · продажа ещё не открыта</p>}
  {onSelect&&<button className="button secondary full" aria-pressed={selected===p.id} disabled={disabled||(!testOrder&&!availability?.[p.id].available)} onClick={()=>onSelect(p.id)}>{selected===p.id?'Выбран':'Выбрать пакет'}</button>}
 </article>)}</div>;
}
export function PackagesOverview({availability,onStart}:{availability?:PackageAvailability;onStart:()=>void}){
 return <section className="packages-overview" aria-labelledby="packages-title"><span className="eyebrow">ОДНА ЮРИДИЧЕСКАЯ ОСНОВА · ТРИ ФОРМАТА</span><h2 id="packages-title">Договор и нужная вам поддержка</h2><p className="package-author"><a href="https://andreyvitko.com/" target="_blank" rel="noopener noreferrer">Андрей Витько</a> · автор юридической методологии</p><p className="package-intro">{PACKAGE_INTRO}</p><PackageCards availability={availability}/><p>Стоимость за один договор. Разовая оплата, без подписки и автоматического продления.</p><button className="button primary" onClick={onStart}>Начать подготовку договора</button><p className="muted">Сначала интервью. Выбрать пакет можно после подтверждения условий.</p></section>;
}
export function PackageCheckout({doc,guest=false,mailEnabled=true,checking=false,comparing,onCompare,busy,ready,testMode=false,email='',availability,onSelect,onPay,onCancel,onCheck,onTest}:{doc:Contract;guest?:boolean;mailEnabled?:boolean;checking?:boolean;comparing:boolean;onCompare:(value:boolean)=>void;busy:boolean;ready:boolean;testMode?:boolean;email?:string;availability?:PackageAvailability;onSelect:(id:PackageId)=>Promise<boolean>;onPay:(email:string,id:PackageId,existingOrderId?:string)=>void;onCancel:(changePackage:boolean)=>void;onCheck:()=>void;onTest:(action:'confirm'|'cancel',chooseAgain?:boolean)=>void}){
 const [receiptEmail,setReceiptEmail]=useState<string|null>(null);
 const deliveryHintId=useId(), addressId=useId();
 const addressField=useVisibleField<HTMLInputElement>();
 const confirmed=Boolean(doc.selectedPackage)||comparing;
 const selected=packageById(doc.selectedPackage),refunded=doc.billing?.state==='refunded';
 const verifying=Boolean(checking||doc.billing?.checkRequired);
 const active=doc.billing?.activePayment;
 const address=active?.deliveryEmail??receiptEmail??email;
 const addressLimit=useDeliveryEmailLimit(address,deliveryHintId);
 const differentPayment=Boolean(active&&active.packageId!==selected?.id);
 const snapshot=active&&!differentPayment&&doc.order?.snapshot.id===active.packageId ? doc.order.snapshot : undefined;
 const test=doc.billing?.testOrder;
 function cancel(changePackage:boolean){
   if(active?.deliveryEmail)setReceiptEmail(active.deliveryEmail);
   onCancel(changePackage);
 }
 if(doc.billing?.state==='refund_pending'||doc.order?.access?.pending)
   return <section className="order-panel"><h2>Проверяем частичный возврат</h2><p>Платные результаты временно недоступны. Оплачивать договор повторно не нужно.</p></section>;
 if(test){
   const pack=packageById(test.packageId)!;
   return <section className="package-checkout" aria-label="Тестовый заказ">
     <p className="eyebrow">Тестовый заказ</p>
     {comparing?<><h2>Выберите пакет для проверки</h2><PackageCards testOrder selected={test.status==='NEW'?test.packageId:null} disabled={busy}
       onSelect={async id=>{if(await onSelect(id))onCompare(false)}}/></>
     :<div className="order-confirmation" data-guide="test-checkout">
       <h2>{pack.name}</h2><ul>{packageContents(pack).map(line=><li key={line}>{line}</li>)}</ul>
       <p>Стоимость пакета — {rubles(pack.amount)}. Сумма к списанию — 0 ₽.</p>
       {test.status==='NEW'?<>
         <p>Подтвердите тестовую оплату, чтобы открыть договор и передать заказ на исполнение.</p>
         <div className="test-order-actions"><button type="button" className="button primary" disabled={busy} onClick={()=>onTest('confirm')}>Подтвердить тестовую оплату</button>
           <button type="button" className="button secondary" disabled={busy} onClick={()=>onTest('cancel')}>Отменить тестовую оплату</button></div>
       </>:<p role="status">Тестовая оплата отменена. Для новой проверки выберите пакет ещё раз.</p>}
       <button type="button" className="text-button" disabled={busy} onClick={()=>test.status==='NEW'?onTest('cancel',true):onCompare(true)}>{test.status==='NEW'?'Сменить пакет':'Выбрать пакет'}</button>
     </div>}
   </section>;
 }
 if(refunded)return <section className="order-panel"><h2>Оплата возвращена</h2><p>Доступ к полному тексту закрыт после возврата. Если это произошло по ошибке, обратитесь в поддержку.</p><button data-guide="check-payment" className="button secondary" disabled={busy} onClick={onCheck}>Проверить оплату</button></section>;
 return <section className="package-checkout" aria-label="Выбор пакета и оплата">
  <span className="eyebrow">ЧЕРНОВИК ДОГОВОРА</span>
  <DraftPreview key={doc.id} doc={doc}/>
  <details className="collected-terms"><summary>Ваши условия договора</summary><dl>{fields(doc.kind).filter(f=>doc.facts[f.key]).map(f=><div key={f.key}><dt>{f.label}</dt><dd>{doc.facts[f.key]}</dd></div>)}</dl>{doc.context&&<p>{doc.context}</p>}<p>Неуказанные сведения останутся отмечены для уточнения в договоре.</p></details>
  {!selected&&<label data-guide="confirm-conditions" className="terms-confirm"><input type="checkbox" checked={confirmed} onChange={e=>onCompare(e.target.checked)}/>Я прочитал черновик и готов выбрать пакет.</label>}
  {(!selected||comparing&&!active)?<><h2>Как вы хотите получить договор?</h2><p>Во все пакеты входит договор на основе шаблонов из более чем десятилетней юридической практики Андрея Витько.</p><PackageCards availability={availability} selected={doc.selectedPackage} disabled={busy||!confirmed} onSelect={async id=>{if(await onSelect(id))onCompare(false)}}/></>:<div data-guide="order-confirmation" className="order-confirmation"><span className="eyebrow">ПРОВЕРЬТЕ ЗАКАЗ</span><h2>{snapshot?.name||selected.name}</h2><ul>{(snapshot?.contents||packageContents(selected)).map(t=><li key={t}>{t}</li>)}</ul><p>Копирование текста, ручные правки и скачивание Word / TXT. Две ИИ-операции после оплаты.</p><div className="order-terms">{(snapshot?.terms||availability?.[selected.id].terms||[]).map(t=><p key={t}>{t}</p>)}</div><p className="package-price">Итого: {rubles(snapshot?.amount||selected.amount)}</p><p>Разовая оплата за один договор. Без подписки и автоматического продления.</p>
   {(!active||active.canCancel)&&<div className="payment-actions">
    <button type="button" className="text-button" disabled={busy||(!active&&verifying)}
      onClick={()=>active?cancel(true):onCompare(true)}>Сменить пакет</button>
    {active&&<button type="button" className="text-button" disabled={busy} onClick={()=>cancel(false)}>Отменить оплату</button>}
   </div>}
   {active?.canCancel&&<p className="muted">При смене пакета мы отменим текущую ссылку на оплату. Сначала закройте страницу банка. Если уже подтвердили платёж, нажмите «Проверить оплату».</p>}
   {!snapshot&&availability&&!availability[selected.id].available&&<p role="status">Продажа этого пакета приостановлена. Нажмите «Сменить пакет», чтобы выбрать доступный вариант.</p>}
   {testMode&&<p role="status">Тестовый режим Т-Банка. Только тестовая карта.</p>}
   {!differentPayment&&!verifying&&<form onSubmit={e=>{e.preventDefault();if(!addressLimit.tooLong)onPay(address.trim(),selected.id,snapshot?doc.order?.id:undefined)}}>
    <div className="receipt-email ym-hide-content">
      <label htmlFor={addressId}>{guest?(active?.deliveryEmail?'Адрес при оформлении платежа':'На какой адрес отправить готовый договор?'):'Email для чека'}</label>
      <div className="receipt-address">
        <input ref={addressField} id={addressId} type="email" name="receiptEmail" autoComplete="email" inputMode="email"
          className="ym-disable-keys" placeholder="name@example.ru" autoCapitalize="none" spellCheck={false} {...addressLimit.inputProps}
          required value={address} disabled={busy} readOnly={Boolean(active?.deliveryEmail)}
          onChange={e=>setReceiptEmail(e.target.value)}/>
        {guest&&!active&&address.trim()&&<button type="button" className="text-button" disabled={busy}
          onClick={()=>{addressField.current?.focus();addressField.current?.select();}}>Изменить</button>}
      </div>
    </div>
    {addressLimit.warning}
    <p id={deliveryHintId} className="muted delivery-hint">
      {guest
        ? (active?.deliveryEmail?<>Адрес закреплён за платежом. <a href="#guest-delivery" className="text-button">Проверить доставку</a></>:'Проверьте адрес перед оплатой. На него придут договор и чек. Позже вы сможете войти в кабинет по ссылке из письма.')
        : !mailEnabled ? 'Отправка договоров на почту временно недоступна. После оплаты скачайте Word в личном кабинете.'
        : <>После подтверждения оплаты отправим договор в Word на почту аккаунта{email&&<> <bdi dir="ltr" className="ym-hide-content">{email}</bdi></>}. {!active&&'Для чека можно указать другой адрес.'}</>}
    </p>
    <button className="button primary full" disabled={busy||!ready||addressLimit.tooLong||(!snapshot&&!availability?.[selected.id].available)}>Оплатить {rubles(snapshot?.amount||selected.amount)}</button>
   </form>}
  </div>}
  {active?.cancelPending?<p role="status">Ждём подтверждения отмены от банка. Повторно платить не нужно. Нажмите «Проверить оплату» через несколько секунд.</p>
   :verifying?<p role="status">{uncertainPayment}</p>
   :active&&!active.canCancel?<p role="status">Банк обрабатывает платёж за пакет «{active.name}». Проверьте оплату, прежде чем менять пакет.</p>
   :active&&differentPayment&&<p role="status">У вас открыта оплата пакета «{active.name}». Нажмите «Отменить оплату», чтобы оплатить выбранный пакет.</p>}
  {(!guest||selected)&&!ready&&<p className="muted" role="status">Оплата пока недоступна. Черновик сохранён — вернитесь к нему позже.</p>}
  {(!guest||active||verifying)&&<><button data-guide="check-payment" className="button secondary" disabled={busy} onClick={onCheck}>Проверить оплату</button><p className="muted">Правки и скачивание откроются после подтверждения оплаты банком. Возврат на сайт сам по себе не означает успешную оплату.</p></>}
 </section>;
}
function ConsultationResult({order,busy,onAccept}:{order:ServiceOrder;busy:boolean;onAccept?:()=>void}){
 const {consultationStatus:status,consultationAt:at,bookingEnabled,bookingMethod}=order;
 const missed=missedConsultation(status);
 const zone=bookingEnabled||missed?(Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC'):order.timezone;
 const paid=order.paid&&order.paymentStatus!=='REFUNDED';
 const checking=order.google?.sync==='pending'||order.google?.sync==='conflict';
 const title=!paid?'Запись недоступна':order.google?.sync==='conflict'?'Время уточняется. Откройте чат с Андреем.':
   checking?'Проверяем запись':status==='completed'?'Консультация состоялась':
   status==='no_show'?'Вы пропустили встречу. Один бесплатный перенос доступен в чате.':
   status==='manual_review'?'Повторная неявка. Обсудите дальнейшие действия с Андреем в чате.':
   status==='scheduled'?'Вы записаны на консультацию':order.bookingPending?'Проверяем запись':
   bookingEnabled&&status==='cancelled'?'Встреча отменена. Выберите новое время в чате с Андреем.':
   bookingEnabled?'Выберите время в чате с Андреем':status==='offered'?'Предложено время — подтвердите запись':'Ожидается предложение времени';
 return <div>
   <h3>Консультация · {order.snapshot.consultationMinutes} минут</h3>
   <p>{title}</p>
   {paid&&at&&zone&&<p>
     {checking?'Время в заказе · ':missed&&'Пропущенная встреча · '}
     {bookingEnabled||missed?<ConsultationTime start={Date.parse(at)} zone={zone}/>:
       new Intl.DateTimeFormat('ru-RU',{dateStyle:'long',timeStyle:'short',timeZone:zone}).format(new Date(at))}
     <br/>Часовой пояс · {zone}
   </p>}
   {paid&&bookingEnabled&&!order.google&&<p>{bookingMethod&&consultationMethods[bookingMethod]+' · '}Учебный календарь</p>}
   {paid&&bookingEnabled&&order.google?.sync==='synced'&&status==='scheduled'&&bookingMethod&&<p>
     {consultationMethods[bookingMethod]} · {bookingMethod!=='meet'?'Контакт для связи вы получите в чате.':
       order.google.meet==='ready'?'Войти во встречу можно в чате заказа.':
       order.google.meet==='failed'?'Уточните способ подключения в чате.':'Ссылка готовится.'}
   </p>}
   {paid&&!bookingEnabled&&status==='offered'&&onAccept&&<button data-guide="consultation-confirm" className="button secondary" disabled={busy} onClick={onAccept}>Подтвердить время</button>}
   {paid&&!missed&&!order.google&&!bookingEnabled&&order.meetingUrl&&<a className="text-button" href={order.meetingUrl} target="_blank" rel="noopener noreferrer">Ссылка на встречу</a>}
 </div>;
}

export function OrderResults({order,busy,onAccept,onRefresh,children}:{order:ServiceOrder;busy:boolean;onAccept?:()=>void;onRefresh:()=>void;children?:React.ReactNode}){
 const p=order.snapshot;
 const access=resultAccess(order);
 const waiting=order.review?.status==='waiting'&&(access.review||access.video||access.consultation);
 const partial=order.paymentStatus==='PARTIAL_REFUNDED';
 const closed='Доступ закрыт после возврата.';
 const payment=order.isTest&&order.paid?'Тестовая оплата подтверждена':partial?'Частичный возврат':
   order.paid?'Оплачено':order.paymentStatus==='REFUNDED'?'Оплата возвращена':'Оплата не подтверждена';
 return <section data-guide="order-results" className="order-panel" aria-label="Ваш заказ">
  <div className="section-heading"><div><span className="eyebrow">{order.isTest?'ТЕСТОВЫЙ ЗАКАЗ':'ВАШ ЗАКАЗ'}</span><h2>{p.name}{order.isTest?' · без списания':' · '+rubles(p.amount)}</h2></div><button className="text-button" disabled={busy} onClick={onRefresh}>Обновить статус</button></div>
  {access.pending?<p role="status">Проверяем частичный возврат. Платные результаты временно недоступны. Переписка и история заказа сохранены.</p>:
    !order.paid?<p>{payment} · Платные результаты недоступны.</p>:
    <p>{payment} · {waiting?(access.review?'Ожидает отправки на проверку':'Выберите версию для Андрея'):
      order.complete?'Все результаты получены':'Ожидаются результаты'}</p>}
  {children}
  <ReviewResults order={order}/>
  {order.paid&&!partial&&!access.pending&&<ul>{p.contents.map(t=><li key={t}>{t}</li>)}</ul>}
  {order.paid&&!access.pending&&(!waiting||partial)&&<div className="results-grid">
   <div><h3>Договор</h3><p>{access.contract?'Доступен ниже. Можно редактировать и скачать.':closed}</p></div>
   {p.signature&&!hasReviewResults(order)&&<div><h3>Подпись Андрея Витько</h3>
     {!access.review?<p>{closed}</p>:order.signatureReady?<a className="text-button" href={`/api/service-orders/${order.id}/signature`}>Скачать подписанный PDF</a>:<p>Ожидает подготовки подписанного документа</p>}</div>}
   {p.video&&<div className={order.videoFileReady&&!order.videoMessageSeq&&access.video?'order-video-result':undefined}><h3>Видеоразбор</h3>
     {access.video?<OrderVideo order={order}/>:<p>{closed}</p>}</div>}
   {p.consultationMinutes>0&&(access.consultation?<ConsultationResult order={order} busy={busy} onAccept={onAccept}/>:
     <div><h3>Консультация</h3><p>{closed}</p></div>)}
  </div>}
  <details><summary>Условия получения при покупке</summary>
   {(partial||!order.paid)&&<ul>{p.contents.map(t=><li key={t}>{t}</li>)}</ul>}
   {p.terms.map(t=><p key={t}>{t}</p>)}</details>
 </section>;
}
