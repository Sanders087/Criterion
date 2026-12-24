'use client';

import {useVisibleField} from './use-visible-field';
import {useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent} from 'react';
import {ArrowDown, CalendarDays, CalendarX2, CheckCircle2, Download, FileText, MessageCircle, Paperclip, Send, Video, X} from 'lucide-react';
import type {ChatItem, ChatPage} from '../lib/criterion/chat-types';
import {ApiError, asClientError, requestJson} from '../lib/criterion/client-session';
import type {ServiceOrder} from '../lib/criterion/packages';
import {accessKey,resultAccess} from './order-access';
import {CriterionError} from './criterion-error';
import {ConsultationBooking} from './consultation-schedule';
import {VideoCircle} from './video-circle';
import {expiredVideoText,useVideoExpired} from './video-access';
import {VideoComposer} from './video-composer';
import {IssueDownloads} from './review-results';
import './order-chat.css';

type Props = {order:ServiceOrder; onOrder?:(order:ServiceOrder)=>void; reviewer?:boolean; videoControls?:{busy:boolean;setBusy:(value:boolean)=>void;refresh:(message?:string)=>void}};
type Fail = (cause:ApiError)=>void;
const statuses:Record<ChatPage['status'],string>={
  submitted:'Версия передана', working:'Договор на проверке', issued:'Договор проверен',
  complete:'Заказ выполнен', refunded:'Оплата возвращена',
};
const dateFormat = new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
const headers={'Content-Type':'application/json'};

function combine(current:ChatItem[],added:ChatItem[]){
  if(!added.length)return current;
  const all=new Map(current.map(item=>[item.seq,item]));
  for(const item of added)all.set(item.seq,item);
  return [...all.values()].sort((a,b)=>a.seq-b.seq);
}

function VideoMessage({item,endpoint,reviewer}:{item:ChatItem;endpoint:string;reviewer:boolean}){
  const expired=useVideoExpired(item.video?.expiresAt,item.videoExpired);
  const at=<time dateTime={new Date(item.at).toISOString()}>{dateFormat.format(item.at)}</time>;
  if(expired||!item.video)return <li className="order-chat-event" data-seq={item.seq} data-video-expired="true">
    <Video aria-hidden="true" size={18}/><div>{expiredVideoText}{at}</div>
  </li>;
  return <li className="circle-message" data-seq={item.seq} data-clip={item.video.id} data-mine={reviewer}>
    <header><strong>{reviewer?'Вы':'Андрей'} · Видеоразбор</strong>{at}</header>
    <VideoCircle endpoint={endpoint} clip={item.video}/>
  </li>;
}

function Message({item,reviewer,endpoint,filesAllowed,videoAllowed}:{
  item:ChatItem;reviewer:boolean;endpoint:string;filesAllowed:boolean;videoAllowed:boolean;
}){
  const mine=item.author===(reviewer?'reviewer':'customer');
  const at=<time dateTime={new Date(item.at).toISOString()}>{dateFormat.format(item.at)}</time>;
  if(item.author==='system'){
    if(item.kind==='video'&&videoAllowed&&(item.video||item.videoExpired)){
      return <VideoMessage item={item} endpoint={endpoint} reviewer={reviewer}/>;
    }
    if(item.kind==='issue'&&item.issueNumber&&filesAllowed){
      return <li className="order-chat-event" data-seq={item.seq} data-issue={item.issueNumber}>
        <FileText size={18} aria-hidden="true"/>
        <div>{item.text}
          <IssueDownloads endpoint={endpoint} number={item.issueNumber}/>
          {at}
        </div>
      </li>;
    }
    const label=item.kind==='video'?(videoAllowed?'Видеоразбор выдан':'Видеоразбор недоступен'):
      !filesAllowed&&['issue','signature'].includes(item.kind)?'Файлы проверенного договора недоступны':item.text;
    const Icon=item.kind==='video'?Video:['no_show','manual_review','cancelled'].includes(item.kind)?CalendarX2:
      ['offer','accept','booking_pending','booked','rescheduled'].includes(item.kind)?CalendarDays:
      item.kind==='signature'||item.kind==='submitted'?FileText:CheckCircle2;
    return <li className="order-chat-event" data-seq={item.seq}>
      <Icon aria-hidden="true" size={18}/><div>{label}{at}</div>
    </li>;
  }
  const file=item.file;
  return <li className="order-chat-bubble" data-mine={mine} data-seq={item.seq}>
    <div><strong>{mine?'Вы':reviewer?'Клиент':'Андрей'}</strong>{at}</div>
    {item.text&&<p dir="auto">{item.text}</p>}
    {file&&filesAllowed ? <a href={endpoint+'/attachments/'+encodeURIComponent(file.id)}
      download={file.name} referrerPolicy="no-referrer">
      <Download size={17} aria-hidden="true"/><bdi>{file.name}</bdi>
      <small>{Math.ceil(file.size/1024)} КБ</small>
    </a> : item.kind==='file'&&<small>Вложение недоступно</small>}
  </li>;
}

function Composer({endpoint,canAttach,onSent,onDenied}:{
  endpoint:string;canAttach:boolean;onSent:(item:ChatItem)=>void;onDenied:Fail;
}){
  const [text,setText]=useState('');
  const [file,setFile]=useState<File|null>(null);
  const [error,setError]=useState<ApiError|null>(null);
  const [sending,setSending]=useState(false);
  const input=useVisibleField<HTMLTextAreaElement>();
  const sendingRequest=useRef<AbortController|null>(null);
  const previous=useRef<{requestId:string;text:string;file:File|null}|null>(null);
  const attachment=canAttach?file:null;
  const ready=!!(text.trim()||attachment)&&!sending;
  useEffect(()=>()=>sendingRequest.current?.abort(),[]);

  function chooseFile(next:File|null){
    setError(null);
    if(next&&(!next.size||next.size>5*1024*1024||!/[.](pdf|jpe?g|png)$/i.test(next.name))){
      setError(new ApiError(400,'Выберите непустой PDF, PNG или JPEG размером до 5 МБ.'));
      setFile(null);
      return;
    }
    setFile(next);
  }
  async function send(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!ready||sendingRequest.current)return;
    const controller=new AbortController();
    sendingRequest.current=controller;
    setSending(true);setError(null);
    try {
      const bodyText=text.trim();
      // The response can be lost after a successful insert. Retry the identical payload with the same key.
      const last=previous.current;
      const requestId=last&&last.text===bodyText&&last.file===attachment ? last.requestId : crypto.randomUUID();
      previous.current={requestId,text:bodyText,file:attachment};
      let init:RequestInit={headers,body:JSON.stringify({requestId,text:bodyText})};
      if(attachment){
        const body=new FormData();
        body.set('requestId',requestId);
        body.set('text',bodyText);
        body.set('file',attachment);
        init={body};
      }
      const {item}=await requestJson<{item:ChatItem}>(endpoint+(attachment?'/attachments':'/messages'),{
        ...init,method:'POST',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(60000)]),
      },'message');
      if(controller.signal.aborted)return;
      if(!item?.seq)throw new ApiError(0,'Не удалось подтвердить отправку. Повторите попытку.','CLIENT_RESPONSE_INVALID','message');
      previous.current=null;
      setText('');setFile(null);
      onSent(item);
    } catch(cause) {
      if(controller.signal.aborted)return;
      const problem=asClientError(cause,'message');
      if(attachment&&[403,404].includes(problem.status)){setFile(null);setError(problem);}
      else if([401,403,404].includes(problem.status))onDenied(problem);
      else setError(problem);
    } finally {
      sendingRequest.current=null;
      if(!controller.signal.aborted)setSending(false);
    }
  }
  return <form className="order-chat-compose" onSubmit={send}>
    {attachment&&<div className="order-chat-selected">
      <FileText size={17} aria-hidden="true"/><bdi>{attachment.name}</bdi>
      <button type="button" disabled={sending} aria-label="Убрать файл" onClick={()=>chooseFile(null)}><X size={17}/></button>
    </div>}
    <textarea ref={input} aria-label="Сообщение" rows={2} maxLength={4000} value={text} readOnly={sending}
      autoComplete="off" placeholder="Напишите сообщение…" onChange={event=>{setText(event.target.value);setError(null)}}
      onKeyDown={event=>{
        if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)&&!event.nativeEvent.isComposing){
          event.preventDefault();event.currentTarget.form?.requestSubmit();
        }
      }}/>
    <div className="order-chat-tools">
      {canAttach&&<label className="order-chat-upload">
        <Paperclip size={17} aria-hidden="true"/>Прикрепить файл
        <input type="file" aria-label="Прикрепить файл" accept="application/pdf,image/png,image/jpeg,.pdf,.png,.jpeg,.jpg"
          disabled={sending} onChange={event=>{
            const selected=event.target.files?.[0];
            event.target.value='';
            if(selected)chooseFile(selected);
          }}/>
      </label>}
      {text.length>=3500&&<small>{text.length} / 4000</small>}
      <button className="button primary" disabled={!ready} type="submit">
        <Send size={16} aria-hidden="true"/>{sending?'Отправляем…':error&&error.operation==='message'?'Повторить отправку':'Отправить сообщение'}
      </button>
    </div>
    {canAttach&&<small>Один файл PDF, PNG или JPEG до 5 МБ</small>}
    <CriterionError error={error}/>
  </form>;
}

function Conversation({order,reviewer=false,onDenied,videoControls,onOrder}:Props&{onDenied:Fail}){
  const endpoint='/api/service-orders/'+encodeURIComponent(order.id);
  const [page,setPage]=useState<ChatPage|null>(null);
  const [problem,setProblem]=useState<ApiError|null>(null);
  const [historyError,setHistoryError]=useState<ApiError|null>(null);
  const [earlier,setEarlier]=useState(false);
  const [videoTarget,setVideoTarget]=useState<number|null>(null);
  const [away,setAway]=useState(false);
  const [visible,setVisible]=useState(false);
  const [retry,setRetry]=useState(0);
  const feed=useRef<HTMLDivElement>(null);
  const bottom=useRef<HTMLDivElement>(null);
  const follow=useRef(true);
  const oldHeight=useRef<number|null>(null);
  const cursor=useRef(0);
  const session=useRef<AbortController|null>(null);
  const access=resultAccess(order);
  const refunded=!order.paid||order.paymentStatus==='REFUNDED'||page?.status==='refunded';
  const filesAllowed=!refunded&&access.review;
  const videoAllowed=!refunded&&access.video;
  const documentAllowed=reviewer?(filesAllowed||videoAllowed||access.consultation):access.contract;
  const latest=page?.items.at(-1)?.seq??0;
  const knownVersion=useEffectEvent(()=>onOrder?order.version:undefined);
  const notifyOrder=useEffectEvent((next:ServiceOrder)=>{
    if(next.id===order.id&&(next.version>order.version||(next.version===order.version&&
      order.review?.status==='submitted'&&next.review?.status==='working')))onOrder?.(next);
  });

  useEffect(()=>{
    const controller=new AbortController();
    session.current=controller;
    const signal=controller.signal;
    let pending=false;
    async function update(){
      if(pending||signal.aborted||document.hidden)return;
      pending=true;
      try {
        // Only a GET advances the cursor. A concurrent POST response could skip incoming messages.
        for(let i=0;i<5;i++){
          const after=cursor.current;
          const query=new URLSearchParams();
          if(after)query.set('after',String(after));
          const version=knownVersion();
          if(version!==undefined)query.set('version',String(version));
          const data=await requestJson<ChatPage>(endpoint+'/messages'+(query.size?'?'+query:''),{
            cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),
          },'open');
          if(signal.aborted)return;
          if(data.updatedOrder)notifyOrder(data.updatedOrder);
          const next=Math.max(after,...data.items.map(item=>item.seq));
          cursor.current=next;
          setPage(current=>{
            if(!current)return {...data,items:combine([],data.items)};
            const readThrough=Math.max(current.readThrough,data.readThrough);
            const unread=readThrough>=next?0:data.unread;
            if(!data.items.length&&current.status===data.status&&current.readThrough===readThrough&&current.unread===unread)return current;
            return {
              items:combine(current.items,data.items),status:current.status==='refunded'?'refunded':data.status,
              hasMore:after?current.hasMore:data.hasMore,readThrough,unread,
            };
          });
          setProblem(null);
          if(!after||!data.hasMore||next<=after)break;
        }
      } catch(cause) {
        if(signal.aborted)return;
        const error=asClientError(cause,'open');
        if([401,403,404].includes(error.status))onDenied(error);
        else setProblem(error);
      } finally {pending=false;}
    }
    void update();
    const interval=window.setInterval(update,5000);
    document.addEventListener('visibilitychange',update);
    window.addEventListener('pageshow',update);
    window.addEventListener('online',update);
    window.addEventListener('focus',update);
    return ()=>{
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange',update);
      window.removeEventListener('pageshow',update);
      window.removeEventListener('online',update);
      window.removeEventListener('focus',update);
    };
  },[endpoint,onDenied,retry]);

  useEffect(()=>{
    const chat=feed.current?.closest('#order-chat');
    const seq=order.videoMessageSeq;
    if(!chat||!seq||!videoAllowed)return;
    const jump=()=>{setHistoryError(null);setVideoTarget(seq);};
    chat.addEventListener('criterion:show-video',jump);
    return ()=>chat.removeEventListener('criterion:show-video',jump);
  },[order.videoMessageSeq,videoAllowed]);

  async function loadPrevious(){
    const first=page?.items[0]?.seq;
    const signal=session.current?.signal;
    if(!first||!signal||earlier)return;
    setEarlier(true);setHistoryError(null);
    try {
      const data=await requestJson<ChatPage>(endpoint+'/messages?before='+first,{
        cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),
      },'open');
      if(signal.aborted)return;
      oldHeight.current=feed.current?.scrollHeight??null;
      setPage(current=>current&&({...current,items:combine(current.items,data.items),hasMore:data.hasMore,
        status:data.status==='refunded'?'refunded':current.status}));
    } catch(cause) {
      if(signal.aborted)return;
      const error=asClientError(cause,'open');
      if([401,403,404].includes(error.status))onDenied(error);
      else setHistoryError(error);
    } finally {setEarlier(false);}
  }
  useLayoutEffect(()=>{
    const node=feed.current;
    if(!node)return;
    if(oldHeight.current!==null){
      node.scrollTop+=node.scrollHeight-oldHeight.current;
      oldHeight.current=null;
    } else if(follow.current)node.scrollTop=node.scrollHeight;
  },[page?.items,page?.hasMore]);

  useEffect(()=>{
    const end=bottom.current;
    if(!end)return;
    let inView=false;
    function observe(){setVisible(inView&&!document.hidden)}
    const observer=new IntersectionObserver(([entry])=>{inView=entry.isIntersecting;observe()});
    observer.observe(end);
    document.addEventListener('visibilitychange',observe);
    return ()=>{observer.disconnect();document.removeEventListener('visibilitychange',observe)};
  },[]);
  // Page backwards without skipping the messages between the clip and the live cursor.
  const seekVideo=useEffectEvent(()=>{
    if(!videoTarget||!page||earlier||problem||historyError)return;
    const player=feed.current?.querySelector<HTMLButtonElement>(`[data-seq="${videoTarget}"] .circle-toggle`);
    if(player){
      follow.current=false;
      player.focus({preventScroll:true});
      player.scrollIntoView({block:'center'});
      setVideoTarget(null);
    }else if(page.hasMore&&page.items[0]?.seq>videoTarget){
      void loadPrevious();
    }else if(latest>=videoTarget||!videoAllowed){
      setVideoTarget(null);
    }
  });
  useEffect(()=>{
    if(!videoTarget)return;
    const frame=requestAnimationFrame(seekVideo);
    return ()=>cancelAnimationFrame(frame);
  },[videoTarget,page,earlier,problem,historyError,videoAllowed]);

  const readThrough=page?.readThrough??0;
  const unread=page?.unread??0;
  useEffect(()=>{
    // Do not advance read receipts for a chat outside the viewport or while reading older messages.
    if(!visible||away||!unread||latest<=readThrough)return;
    const controller=new AbortController();
    const signal=controller.signal;
    async function mark(){
      try {
        await requestJson(endpoint+'/messages',{method:'PATCH',headers,body:JSON.stringify({readThrough:latest}),
          signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])},'save');
        if(!signal.aborted)setPage(current=>current&&({...current,readThrough:Math.max(current.readThrough,latest),
          unread:current.items.at(-1)?.seq===latest?0:current.unread}));
      } catch(cause) {
        if(signal.aborted)return;
        const error=asClientError(cause,'save');
        if([401,403,404].includes(error.status))onDenied(error);
        else timer=window.setTimeout(mark,5000);
      }
    }
    let timer=window.setTimeout(mark,300);
    return ()=>{controller.abort();window.clearTimeout(timer)};
  },[visible,away,unread,latest,readThrough,endpoint,onDenied]);

  function trackPosition(){
    const node=feed.current;
    if(!node)return;
    follow.current=node.scrollHeight-node.clientHeight-node.scrollTop<24;
    setAway(!follow.current);
  }
  function jumpToDocument(){
    const target=document.getElementById('review-document');
    target?.focus({preventScroll:true});
    target?.scrollIntoView({block:'start'});
  }
  return <>
    <div className="order-chat-head">
      <MessageCircle size={23} aria-hidden="true"/>
      <div>
        <h2>{reviewer?'Чат с клиентом':'Чат с Андреем'}</h2>
        <span role="status">{refunded?statuses.refunded:access.pending?'Сверка частичного возврата':order.review?.changesRequested&&access.review&&access.contract?(reviewer?'Ждём правок клиента':'Андрей просит внести правки'):page?statuses[page.status]:'Подключаемся…'}</span>
      </div>
      {!refunded&&documentAllowed&&<button type="button" className="text-button" onClick={jumpToDocument}>
        <FileText size={16} aria-hidden="true"/>К договору
      </button>}
    </div>
    {problem&&<div className="order-chat-error">
      <CriterionError error={problem}/>
      <button type="button" className="text-button" onClick={()=>setRetry(value=>value+1)}>Обновить чат</button>
    </div>}
    <div className="order-chat-body">
      <div ref={feed} className="order-chat-feed" tabIndex={0} role="group" aria-label="История сообщений" onScroll={trackPosition}>
        {page?.hasMore&&<button type="button" className="text-button" disabled={earlier} onClick={loadPrevious}>
          {earlier?(videoTarget?'Ищем видео…':'Загружаем…'):'Показать предыдущие сообщения'}
        </button>}
        <CriterionError error={historyError}/>
        {page&&!page.items.length&&<p className="order-chat-empty">Здесь можно обсудить договор и уточнить детали заказа.</p>}
        <ol>{page?.items.map(item=><Message key={item.seq} item={item} reviewer={reviewer}
          endpoint={endpoint} filesAllowed={filesAllowed} videoAllowed={videoAllowed}/>)}</ol>
        <div ref={bottom} className="order-chat-end"/>
      </div>
      {away&&<button type="button" className="order-chat-down" onClick={()=>{
        const node=feed.current;
        if(node){node.scrollTop=node.scrollHeight;trackPosition()}
      }}><ArrowDown size={16} aria-hidden="true"/>{unread?'Новые сообщения · '+unread:'К последним'}</button>}
    </div>
    {page&&!reviewer&&!refunded&&access.consultation&&order.bookingEnabled&&order.snapshot.consultationMinutes>0&&
      <ConsultationBooking order={order} onBooked={updated=>{onOrder?.(updated);setRetry(n=>n+1)}}/>}
    {page&&reviewer&&videoControls&&videoAllowed&&order.snapshot.video&&order.snapshot.id==='video'&&
      <VideoComposer order={order} {...videoControls} refresh={message=>{videoControls.refresh(message);setRetry(n=>n+1)}}/>}
    {page&&<Composer endpoint={endpoint} canAttach={reviewer&&filesAllowed} onDenied={onDenied}
      onSent={item=>setPage(current=>current&&({...current,items:combine(current.items,[item])}))}/>}
  </>;
}

function PrivateChat(props:Props){
  const [denied,setDenied]=useState<ApiError|null>(null);
  return <section id="order-chat" className="order-chat ym-hide-content" aria-label="Чат заказа" tabIndex={-1}>
    {denied?<CriterionError error={denied}/>:<Conversation {...props} onDenied={setDenied}/>}
  </section>;
}

export function OrderChat({order,reviewer=false,videoControls,onOrder}:Props){
  if(!order.review||order.review.status==='waiting'||(reviewer&&!order.review.canReview))return null;
  // Reload message metadata when access changes, including when a previously
  // hidden attachment becomes available again after a refund decision.
  return <PrivateChat key={accessKey(order)+':'+reviewer} order={order} reviewer={reviewer} videoControls={videoControls} onOrder={onOrder}/>;
}
