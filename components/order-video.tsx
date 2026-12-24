'use client';
import { useEffect, useRef, useState } from 'react';
import {CheckCircle2,Download} from 'lucide-react';
import {expiredVideoText,useVideoExpired,VideoExpiry} from './video-access';
import {resultAccess} from './order-access';
import type { ServiceOrder } from '../lib/criterion/packages';
import './order-video.css';

export function OrderVideo({order}:{order:ServiceOrder}) {
  const expired=useVideoExpired(order.videoExpiresAt,order.videoExpired);
  if (!resultAccess(order).video) return null;
  if (expired) return <p role="status" data-video-expired="true">{expiredVideoText}. Видеоразбор был выдан.</p>;
  if (order.videoFileReady && order.videoMessageSeq) {
    return <div className="order-video-access">
      <span className="order-video-delivered"><CheckCircle2 size={16} aria-hidden="true"/>Видео в чате</span>
      <button type="button" className="text-button" onClick={()=>{
        const chat=document.getElementById('order-chat');
        chat?.focus({preventScroll:true});
        chat?.scrollIntoView({block:'center'});
        chat?.dispatchEvent(new Event('criterion:show-video'));
      }}>Перейти к видео</button>
      <small><VideoExpiry until={order.videoExpiresAt}/></small>
    </div>;
  }
  if (order.videoFileReady) {
    const src='/api/service-orders/'+encodeURIComponent(order.id)+'/video?v='+order.version;
    return <InlinePlayer key={src} src={src} until={order.videoExpiresAt}/>;
  }
  if (order.videoUrl) {
    return <div className="order-video-access">
      <a className="text-button" href={order.videoUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Открыть персональное видео</a>
      <small><VideoExpiry until={order.videoExpiresAt}/></small>
    </div>;
  }
  if(order.complete||order.deadlines?.some(d=>d.service==='video'&&d.done))
    return <p>Видеоразбор был выдан. Запись недоступна.</p>;
  return <p>Ожидает подготовки видео</p>;
}

function InlinePlayer({src,until}:{src:string;until?:number|null}) {
  const player=useRef<HTMLVideoElement>(null);
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    const node=player.current;
    return ()=>{node?.pause();};
  },[]);
  return <div className="order-video">
    <video ref={player} src={src} controls playsInline preload="metadata" aria-label="Персональный видеоразбор"
      onError={()=>setFailed(true)} onLoadedMetadata={()=>setFailed(false)}/>
    <div className="order-video-access">
      <a className="text-button" href={src+'&download=1'} download referrerPolicy="no-referrer">
        <Download size={16} aria-hidden="true"/>Скачать видео
      </a>
      <small><VideoExpiry until={until}/></small>
    </div>
    {failed&&<div role="status"><p>Не удалось воспроизвести видео. Проверьте соединение и формат файла.</p>
      <button className="text-button" type="button" onClick={()=>{setFailed(false);player.current?.load();}}>Загрузить снова</button></div>}
  </div>;
}
