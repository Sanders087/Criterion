'use client';
import {useEffect,useRef,useState} from 'react';
import {Download,Pause,Play,RefreshCw,Volume2,VolumeX} from 'lucide-react';
import type {ChatItem} from '../lib/criterion/chat-types';
import './video-circle.css';

const expiryDate=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',year:'numeric'});
const clock=(s:number)=>Math.floor(s/60)+':'+String(s%60).padStart(2,'0');

export function VideoCircle({clip,endpoint}:{clip:NonNullable<ChatItem['video']>;endpoint:string}){
  const media=useRef<HTMLVideoElement>(null);
  const [playing,setPlaying]=useState(false);
  const [muted,setMuted]=useState(false);
  const [elapsed,setElapsed]=useState(0);
  const [failed,setFailed]=useState(false);
  const total=clip.durationMs/1000;
  const src=endpoint+'/video?clip='+encodeURIComponent(clip.id);
  const date=new Date(clip.expiresAt);
  useEffect(()=>{
    const node=media.current;
    if(!node)return;
    const pauseOthers=(event:Event)=>{
      if(event.target instanceof HTMLMediaElement&&event.target!==node)node.pause();
    };
    const pauseHidden=()=>{if(document.hidden)node.pause();};
    document.addEventListener('play',pauseOthers,true);
    document.addEventListener('visibilitychange',pauseHidden);
    // Don't request metadata for the whole history on opening a long chat.
    const observer=new IntersectionObserver(entries=>{
      if(entries.some(entry=>entry.isIntersecting)){
        node.preload='metadata';
        observer.disconnect();
      }
    });
    observer.observe(node);
    return ()=>{
      document.removeEventListener('play',pauseOthers,true);
      document.removeEventListener('visibilitychange',pauseHidden);
      observer.disconnect();
      node.pause();
    };
  },[src]);

  async function toggle(){
    const node=media.current;
    if(!node)return;
    if(!node.paused){node.pause();return;}
    if(failed){setFailed(false);node.load();}
    try{await node.play();}
    catch(error){if(!(error instanceof DOMException&&error.name==='AbortError'))setFailed(true);}
  }
  const action=failed?'Загрузить снова':playing?'Пауза':'Воспроизвести';
  const sound=muted?'Включить звук':'Выключить звук';
  return <div className="circle-player">
    <div className="circle-track" style={{background:'conic-gradient(var(--accent-light) '+Math.min(elapsed/total*100,100)+'%, #94b5d33b 0)'}}>
      <video ref={media} src={src} playsInline muted={muted} preload="none" aria-label="Видеоразбор"
        onPlaying={()=>{setPlaying(true);setFailed(false);}}
        onTimeUpdate={event=>setElapsed(event.currentTarget.currentTime)}
        onPause={()=>setPlaying(false)} onEnded={()=>{setElapsed(0);setPlaying(false);}}
        onError={()=>{setPlaying(false);setFailed(true);}}/>
      <button type="button" className="circle-toggle" aria-label={action} onClick={toggle} data-playing={playing}>
        <span>{failed?<RefreshCw size={22}/>:playing?<Pause size={18} fill="currentColor"/>:<Play size={22} fill="currentColor"/>}</span>
      </button>
      <span className="circle-length">{clock(Math.ceil(playing?Math.max(0,total-elapsed):total))}</span>
      <button type="button" className="circle-audio" aria-label={sound} onClick={()=>setMuted(value=>!value)}>
        {muted?<VolumeX size={19}/>:<Volume2 size={19}/>}
      </button>
    </div>
    {failed&&<p role="status">Не удалось открыть запись. Проверьте соединение и повторите попытку.</p>}
    <a className="circle-save" href={src+'&download=1'} download referrerPolicy="no-referrer">
      <Download size={16} aria-hidden="true"/>Скачать видео
    </a>
    <small>Плановый срок хранения до <time dateTime={date.toISOString()}>{expiryDate.format(date)}</time></small>
  </div>;
}
