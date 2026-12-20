'use client';

import {useEffect,useRef,useState,type ChangeEvent} from 'react';
import {Mic,RotateCcw,Send,Square,Upload,Video,X} from 'lucide-react';
import {asClientError,logClientError} from '../lib/criterion/client-session';
import type {ServiceOrder} from '../lib/criterion/packages';
import {VIDEO_MAX_SECONDS} from '../lib/criterion/video-limits';
import {captureVideo} from './video-capture';
import {videoProblem,videoTransfer} from './video-transfer';
import './video-composer.css';

type Props={order:ServiceOrder;busy:boolean;setBusy:(value:boolean)=>void;refresh:(message?:string)=>void};
type Transfer=ReturnType<typeof videoTransfer>;
type Preview={file:File;url:string;recorded:boolean};
type Stage='requesting'|'live'|'finishing'|'preview'|'sending'|'retry'|'error';
const accept='video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v';
const clock=(s:number)=>[Math.floor(s/60),s%60].map(n=>String(n).padStart(2,'0')).join(':');

function Camera({stream}:{stream:MediaStream}){
  const camera=useRef<HTMLVideoElement>(null);
  useEffect(()=>{
    const node=camera.current!;
    node.srcObject=stream;
    return ()=>{node.srcObject=null;};
  },[stream]);
  return <video ref={camera} aria-label="Камера" muted autoPlay playsInline className="vc-camera"/>;
}

export function VideoComposer({order,busy,setBusy,refresh}:Props){
  const dialog=useRef<HTMLDialogElement>(null);
  const picker=useRef<HTMLInputElement>(null);
  const replacement=useRef<HTMLInputElement>(null);
  const player=useRef<HTMLVideoElement>(null);
  const session=useRef<AbortController|null>(null);
  const transfer=useRef<Transfer|null>(null);
  const stop=useRef<(()=>void)|null>(null);
  const sending=useRef(false);
  const [stage,setStage]=useState<Stage|null>(null);
  const [stream,setStream]=useState<MediaStream|null>(null);
  const [preview,setPreview]=useState<Preview|null>(null);
  const [seconds,setSeconds]=useState(0);
  const [sent,setSent]=useState(0);
  const [error,setError]=useState('');
  const [unsupported,setUnsupported]=useState(false);

  function close(){
    session.current?.abort();
    session.current=null;
    dialog.current?.close();
    setStage(null);setStream(null);setPreview(null);
  }

  useEffect(()=>{
    window.addEventListener('pagehide',close);
    return ()=>{
      window.removeEventListener('pagehide',close);
      session.current?.abort();
    };
  },[]);

  // The lifetime of the camera, preview URL and upload is one attempt. Replacing
  // a recording disposes it just like closing the dialog or leaving the page.
  function begin(){
    session.current?.abort();
    const controller=new AbortController();
    session.current=controller;
    controller.signal.addEventListener('abort',()=>{
      stop.current=null;
      transfer.current?.cancel();
      transfer.current=null;
      if(sending.current){sending.current=false;setBusy(false);}
    },{once:true});
    setError('');setSeconds(0);setSent(0);setPreview(null);setStream(null);setUnsupported(false);
    if(!dialog.current?.open)dialog.current?.showModal();
    return controller.signal;
  }

  function fail(message:string){
    setError(message);setStage('error');setStream(null);
  }

  function prepare(file:File,signal:AbortSignal,recorded:boolean){
    if(signal.aborted)return;
    const problem=videoProblem(file);
    if(problem){fail(problem);return;}
    const url=URL.createObjectURL(file);
    signal.addEventListener('abort',()=>URL.revokeObjectURL(url),{once:true});
    setPreview({file,url,recorded});setStage('preview');
  }

  function record(){
    const signal=begin();
    setStage('requesting');
    void captureVideo(signal,{
      started:(source,finish)=>{stop.current=finish;setStream(source);setStage('live');},
      tick:s=>setSeconds(Math.min(VIDEO_MAX_SECONDS,s)),
      finishing:()=>{setStage('finishing');setStream(null);},
      ready:(file,s)=>{setSeconds(Math.min(VIDEO_MAX_SECONDS,s));prepare(file,signal,true);},
      failed:fail,
    });
  }

  function select(event:ChangeEvent<HTMLInputElement>){
    const file=event.target.files?.[0];
    event.target.value='';
    if(file)prepare(file,begin(),false);
  }

  async function send(){
    const signal=session.current?.signal;
    if(!preview||!signal||signal.aborted||busy||sending.current||!(stage==='preview'||stage==='retry'))return;
    sending.current=true;
    player.current?.pause();
    setStage('sending');setBusy(true);setError('');
    try{
      transfer.current??=videoTransfer(order,preview.file);
      await transfer.current.send(n=>{if(!signal.aborted)setSent(n);});
      if(signal.aborted)return;
      close();
      refresh('Видеоразбор отправлен в чат.');
    }catch(cause){
      if(signal.aborted)return;
      const problem=asClientError(cause,'save');
      if([401,403,404,409].includes(problem.status)){
        close();refresh(problem.message);return;
      }
      logClientError(problem);
      setError(problem.message);
      setStage(problem.status===0||problem.status>=500||[408,429].includes(problem.status)?'retry':'error');
    }finally{
      if(!signal.aborted){sending.current=false;setBusy(false);}
    }
  }

  const live=stage==='live',uploading=stage==='sending';
  const limit=clock(VIDEO_MAX_SECONDS);
  const overLimit=!!preview&&!preview.recorded&&seconds>VIDEO_MAX_SECONDS;
  return <div className="video-composer ym-hide-content">
    <button className="button secondary" type="button" disabled={busy} onClick={record}>
      <Video size={17} aria-hidden="true"/>Записать видео
    </button>
    <button className="button secondary" type="button" disabled={busy} onClick={()=>picker.current?.click()}>
      <Upload size={16} aria-hidden="true"/>Загрузить с телефона
    </button>
    <small>До 90 с со звуком · MP4, MOV, WebM · до 128 МБ</small>
    <input ref={picker} type="file" accept={accept} hidden onChange={select}/>
    <dialog ref={dialog} className="vc-dialog" aria-label="Видеокружок"
      onCancel={event=>{event.preventDefault();close();}}>
      {stage&&<>
        <header><h3>Видеокружок</h3>
          <button type="button" className="icon-button" aria-label="Закрыть" onClick={close}><X size={20}/></button>
        </header>
        <div className="vc-body">
          {stage==='requesting'&&<p role="status">Разрешите доступ к камере и микрофону для записи.</p>}
          {stage==='finishing'&&<p role="status">Готовим видео к просмотру…</p>}
          {live&&stream&&<>
            <div className="vc-ring" style={{background:'conic-gradient(var(--accent) '+100*seconds/VIDEO_MAX_SECONDS+'%, var(--line) 0)'}}>
              <Camera stream={stream}/>
            </div>
            <div className="vc-timer" role="timer"><Mic size={17} aria-hidden="true"/>{clock(seconds)} <span>/ {limit}</span></div>
            <p>Запись остановится на отметке {limit}.</p>
          </>}
          {preview&&<>
            <video key={preview.url} ref={player} className="vc-preview" src={preview.url} playsInline
              controls preload="metadata" aria-label="Предпросмотр видео"
              onLoadedMetadata={event=>{
                const duration=event.currentTarget.duration;
                if(Number.isFinite(duration)&&duration>0)setSeconds(Math.ceil(duration));
              }}
              onError={()=>setUnsupported(true)}/>
            {overLimit&&!uploading&&<p role="alert">Видео дольше 90 секунд. Выберите более короткую запись.</p>}
            {!uploading&&!overLimit&&<p>
              {unsupported?'Браузер не может показать видео. При отправке сервер проверит файл и подготовит его для просмотра.':
              'Проверьте изображение и звук. Клиент увидит видео после отправки.'}</p>}
            {uploading&&<div className="vc-progress">
              <progress max={preview.file.size} value={sent} aria-label="Загрузка видео"/>
              <p role="status">{sent===preview.file.size?'Проверяем видео и звук…':'Загружено '+Math.floor(100*sent/preview.file.size)+'%'}</p>
            </div>}
          </>}
          {error&&<p role="alert">{error}</p>}
        </div>
        <div className="vc-actions">
          {live&&<button className="button danger" type="button" onClick={()=>stop.current?.()}>
            <Square size={15} fill="currentColor" aria-hidden="true"/>Остановить запись</button>}
          {(stage==='preview'||stage==='retry')&&<button className="button primary" type="button" disabled={busy||overLimit} onClick={send}>
            <Send size={16} aria-hidden="true"/>{stage==='retry'?'Повторить отправку':'Отправить видео'}</button>}
          {(stage==='error'||(preview&&!uploading))&&<>
            {(preview?.recorded||!preview)&&<button className="button secondary" type="button" onClick={record}>
              <RotateCcw size={16} aria-hidden="true"/>{preview?'Переснять':'Повторить запись'}</button>}
            <input ref={replacement} type="file" hidden accept={accept} onChange={select}/>
            <button type="button" className="text-button" onClick={()=>replacement.current?.click()}>
              {preview?'Выбрать другое видео':'Загрузить с телефона'}</button>
          </>}
          <button className="text-button" type="button" onClick={close}>Отменить</button>
        </div>
      </>}
    </dialog>
  </div>;
}
