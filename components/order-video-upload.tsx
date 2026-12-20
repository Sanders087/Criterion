'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Video } from 'lucide-react';
import { ApiError, asClientError, requestJson } from '../lib/criterion/client-session';
import { isVideoLink, VIDEO_CHUNK_BYTES, VIDEO_LINK_MAX_LENGTH, VIDEO_MAX_BYTES } from '../lib/criterion/video-limits';
import type { ServiceOrder } from '../lib/criterion/packages';
import { CriterionError } from './criterion-error';
import { OrderVideo } from './order-video';

type Props = {
  order:ServiceOrder; busy:boolean; setBusy:(value:boolean)=>void; refresh:(notice?:string)=>void;
  update:(data:{action:'video';url:string},notice:string)=>Promise<boolean>;
};

function videoType(file:File,review:boolean) {
  const type=file.type.toLowerCase();
  if(review&&(type==='video/quicktime'||(!type&&/\.mov$/i.test(file.name))))return 'video/quicktime';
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

export function OrderVideoUpload({order,busy,setBusy,refresh,update}:Props) {
  const [method,setMethod]=useState<'file'|'link'>('file');
  const [invalidLink,setInvalidLink]=useState(false);
  const [file,setFile]=useState<File|null>(null);
  const [sent,setSent]=useState<number|null>(null);
  const [error,setError]=useState<ApiError|null>(null);
  const controller=useRef<AbortController|null>(null);
  const picker=useRef<HTMLInputElement>(null);
  useEffect(()=>()=>controller.current?.abort(),[]);

  async function upload() {
    if (!file || busy || controller.current) return;
    const type=videoType(file,!!order.review);
    if (!type || !file.size || file.size>VIDEO_MAX_BYTES) {
      setError(new ApiError(400,order.review?'Выберите видео MP4, MOV или WebM со звуком до 90 секунд и 128 МБ.':'Выберите непустое видео MP4 или WebM размером до 128 МБ.','VALIDATION_ERROR','save'));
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
  const linkErrorId='video-link-error-'+order.id;
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (method==='file') { void upload(); return; }
    const url=String(new FormData(event.currentTarget).get('url')??'').trim();
    if (!isVideoLink(url)) {
      setInvalidLink(true);
      return;
    }
    setInvalidLink(false);
    void update({action:'video',url},'Ссылка на видео доступна клиенту.');
  }
  return <section className="order-video-upload opd-card" aria-label="Выдача видео">
    <header className="opd-card-heading"><span className="opd-icon"><Video size={20}/></span>
      <div><h2>Персональный видеоразбор</h2></div>
      <span className={'opd-state'+(issued?' opd-state-done':'')}>{issued?'Выдан':'Ожидает видео'}</span>
    </header>
    {issued&&<OrderVideo order={order}/>}
    <form onSubmit={submit} noValidate={method==='link'}>
      <label>Способ выдачи<select value={method} disabled={busy} onChange={event=>{
        setMethod(event.target.value==='link'?'link':'file');setFile(null);setError(null);setInvalidLink(false);
      }}>
        <option value="file">Загрузить файл</option>
        <option value="link">Выдать ссылку</option>
      </select></label>
      {method==='file'?<>
        <label>Файл видео · {order.review?'до 90 секунд со звуком, MP4, MOV или WebM':'MP4 или WebM'}, до 128 МБ
          <input ref={picker} type="file" accept={order.review?".mp4,.mov,.webm,video/mp4,video/quicktime,video/webm":".mp4,.webm,video/mp4,video/webm"} disabled={busy} onChange={e=>{
            setError(null);setFile(e.currentTarget.files?.[0]??null);
          }}/>
        </label>
        {order.review&&<small className="opd-help">Записать видео можно прямо в чате. Предыдущие видеокружки останутся в переписке.</small>}
        <button type="submit" className="button primary" disabled={!file||busy}>
          {issued?(order.review?'Выдать новое видео':'Заменить видео'):'Выдать видео'}
        </button>
        {sent!==null&&file&&<div className="order-video-progress">
          <progress value={sent} max={file.size} aria-label="Загрузка видео"/>
          <span role="status">{sent===file.size?'Сохраняем видео…':'Загружено '+Math.floor(100*sent/file.size)+'%'}</span>
        </div>}
      </>:<>
        <label>Ссылка на персональное видео
          <input key={order.videoUrl} type="url" name="url" placeholder="https://" defaultValue={order.videoUrl||''}
            required maxLength={VIDEO_LINK_MAX_LENGTH} disabled={busy} onChange={()=>setInvalidLink(false)}
            aria-invalid={invalidLink} aria-describedby={invalidLink?linkErrorId:undefined}/>
        </label>
        {invalidLink&&<p id={linkErrorId} className="auth-error" role="alert">Введите HTTPS-ссылку на видео без логина и пароля в адресе.</p>}
        <small className="opd-help">Откройте клиенту доступ к видео в хранилище. Ссылка появится в его заказе.</small>
        <button type="submit" className="button primary" disabled={busy}>
          {order.videoUrl?'Заменить ссылку':'Выдать ссылку'}
        </button>
      </>}
      <CriterionError error={error} onDismiss={()=>setError(null)}/>
      {error&&<button type="button" className="text-button" onClick={()=>refresh()}>Обновить состояние заказа</button>}
    </form>
  </section>;
}
