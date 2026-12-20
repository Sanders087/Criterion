'use client';
import {useCallback,useSyncExternalStore} from 'react';

const localDate=new Intl.DateTimeFormat('ru-RU',{
  day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',timeZoneName:'shortOffset',
});
const maxDelay=2_147_483_647;

// A tab may stay open past the cutoff or return from the back/forward cache.
// A missing timestamp on a legacy result must never start a fresh 90-day term.
export function useVideoExpired(until?:number|null,expired=false){
  const subscribe=useCallback((refresh:()=>void)=>{
    if(expired||until==null||!Number.isFinite(until)||until<=Date.now())return ()=>{};
    const deadline=until;
    let timer:number;
    function schedule(){
      window.clearTimeout(timer);
      const remaining=deadline-Date.now();
      if(remaining<=0){refresh();return;}
      timer=window.setTimeout(schedule,Math.min(remaining,maxDelay));
    }
    schedule();
    document.addEventListener('visibilitychange',schedule);
    window.addEventListener('pageshow',schedule);
    return ()=>{
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange',schedule);
      window.removeEventListener('pageshow',schedule);
    };
  },[until,expired]);
  return useSyncExternalStore(subscribe,
    ()=>expired||(until!=null&&until<=Date.now()),()=>expired);
}

export function VideoExpiry({until}:{until?:number|null}){
  if(until==null||!Number.isFinite(new Date(until).getTime()))return <>Срок доступа не указан</>;
  return <>Доступно до <time className="video-expires" dateTime={new Date(until).toISOString()}>{localDate.format(until)}</time></>;
}

export const expiredVideoText='Срок доступа к видео истёк';
