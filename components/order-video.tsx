'use client';
import { useRef, useState } from 'react';
import {resultAccess} from './order-access';
import type { ServiceOrder } from '../lib/criterion/packages';

export function OrderVideo({order}:{order:ServiceOrder}) {
  if (!resultAccess(order).video) return null;
  if (order.videoFileReady) {
    const src='/api/service-orders/'+encodeURIComponent(order.id)+'/video?v='+order.version;
    return <InlinePlayer key={src} src={src}/>;
  }
  if (order.videoUrl) {
    return <a className="text-button" href={order.videoUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Открыть персональное видео</a>;
  }
  return <p>Ожидает подготовки видео</p>;
}

function InlinePlayer({src}:{src:string}) {
  const player=useRef<HTMLVideoElement>(null);
  const [failed,setFailed]=useState(false);
  return <div className="order-video">
    <video ref={player} src={src} controls playsInline preload="metadata" aria-label="Персональный видеоразбор"
      onError={()=>setFailed(true)} onLoadedMetadata={()=>setFailed(false)}/>
    {failed&&<div role="status"><p>Не удалось воспроизвести видео. Проверьте соединение и формат файла.</p>
      <button className="text-button" type="button" onClick={()=>{setFailed(false);player.current?.load();}}>Загрузить снова</button></div>}
  </div>;
}
