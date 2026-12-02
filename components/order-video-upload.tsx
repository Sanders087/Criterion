'use client';
import { useEffect, useRef, useState } from 'react';
import { Video } from 'lucide-react';
import { ApiError, asClientError, requestJson } from '../lib/criterion/client-session';
import { VIDEO_CHUNK_BYTES, VIDEO_MAX_BYTES } from '../lib/criterion/video-limits';
import type { ServiceOrder } from '../lib/criterion/packages';
import { CriterionError } from './criterion-error';
import { OrderVideo } from './order-video';

type Props = {order:ServiceOrder; busy:boolean; setBusy:(value:boolean)=>void; refresh:(notice?:string)=>void};

function videoType(file:File) {
  const type=file.type.toLowerCase();
  if (type==='video/mp4'||type==='video/webm') return type;
  // Some OS file pickers return an empty MIME type. The server verifies the container.
  if (!type||type==='application/octet-stream') {
    if (/\.mp4$/i.test(file.name)) return 'video/mp4';
    if (/\.webm$/i.test(file.name)) return 'video/webm';
  }
  return null;
}

async function sendChunk(url:string,init:RequestInit) {
  try {
    await requestJson(url,init,'save');
  } catch (e) {
    if (init.signal?.aborted || !(e instanceof ApiError) || ![0,408,502,503,504].includes(e.status)) throw e;
    // A numbered chunk can be sent again when its acknowledgement is lost.
    await requestJson(url,init,'save');
  }
}

export function OrderVideoUpload({order,busy,setBusy,refresh}:Props) {
  const [file,setFile]=useState<File|null>(null);
  const [sent,setSent]=useState<number|null>(null);
  const [error,setError]=useState<ApiError|null>(null);
  const controller=useRef<AbortController|null>(null);
  const picker=useRef<HTMLInputElement>(null);
  useEffect(()=>()=>controller.current?.abort(),[]);

  async function upload() {
    if (!file || busy || controller.current) return;
    const type=videoType(file);
    if (!type || !file.size || file.size>VIDEO_MAX_BYTES) {
      setError(new ApiError(400,'Выберите непустое видео MP4 или WebM размером до 128 МБ.','VALIDATION_ERROR','save'));
      return;
    }
    const request=new AbortController();
    controller.current=request;
    const endpoint='/api/service-orders/'+encodeURIComponent(order.id)+'/video';
    const headers={'Content-Type':'application/json'};
    setBusy(true);setError(null);setSent(0);
    try {
      const {uploadId}=await requestJson<{uploadId:string}>(endpoint,{
        method:'POST',headers,signal:request.signal,body:JSON.stringify({size:file.size,type,version:order.version}),
      },'save');
      for (let start=0;start<file.size;start+=VIDEO_CHUNK_BYTES) {
        const end=Math.min(start+VIDEO_CHUNK_BYTES,file.size);
        await sendChunk(endpoint,{method:'PUT',signal:request.signal,body:file.slice(start,end),
          headers:{'Content-Type':'application/octet-stream','X-Upload-Id':uploadId,'X-Chunk-Index':String(start/VIDEO_CHUNK_BYTES)}});
        setSent(end);
      }
      await requestJson(endpoint,{method:'PATCH',headers,signal:request.signal,body:JSON.stringify({uploadId})},'save');
      setFile(null);
      if (picker.current) picker.current.value='';
      refresh('Видео загружено и доступно клиенту.');
    } catch (cause) {
      if (request.signal.aborted) return;
      const failure=asClientError(cause,'save');
      if (failure.status===409) refresh(failure.message);
      else setError(failure);
    } finally {
      controller.current=null;
      if (!request.signal.aborted) {setSent(null);setBusy(false);}
    }
  }

  const issued=Boolean(order.videoFileReady||order.videoUrl);
  return <section className="order-video-upload opd-card" aria-label="Выдача видео">
    <header className="opd-card-heading"><span className="opd-icon"><Video size={20}/></span>
      <div><h2>Персональный видеоразбор</h2></div>
      <span className={'opd-state'+(issued?' opd-state-done':'')}>{issued?'Выдан':'Ожидает видео'}</span>
    </header>
    {(order.videoFileReady||order.videoUrl)&&<OrderVideo order={order}/>}
    <form onSubmit={e=>{e.preventDefault();void upload();}}>
      <label>Файл видео · MP4 или WebM, до 128 МБ
        <input ref={picker} type="file" accept=".mp4,.webm,video/mp4,video/webm" disabled={busy} onChange={e=>{
          setError(null);setFile(e.currentTarget.files?.[0]??null);
        }}/>
      </label>
      <button type="submit" className="button primary" disabled={!file||busy}>
        {order.videoFileReady||order.videoUrl?'Заменить видео':'Выдать видео'}
      </button>
      {sent!==null&&file&&<div className="order-video-progress">
        <progress value={sent} max={file.size} aria-label="Загрузка видео"/>
        <span role="status">{sent===file.size?'Сохраняем видео…':'Загружено '+Math.floor(100*sent/file.size)+'%'}</span>
      </div>}
      <CriterionError error={error} onDismiss={()=>setError(null)}/>
      {error&&<button type="button" className="text-button" onClick={()=>refresh()}>Обновить состояние заказа</button>}
    </form>
  </section>;
}
