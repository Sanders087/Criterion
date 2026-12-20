'use client';

import {useCallback,useEffect,useId,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {CircleHelp,Sparkles,X} from 'lucide-react';

export type GuideStep={id:string;target:string;title:string;body:string};
type Preference={choice:'enabled'|'disabled'|null;seen:string[]};
type Geometry={stepId:string;left:number;top:number;width:number;height:number;tipLeft:number;tipTop:number;viewportWidth:number;viewportHeight:number;docked:boolean;tipHeight:number};
const STORAGE='criterion:onboarding:1';
const EMPTY:Preference={choice:null,seen:[]};
function readPreference():Preference{
 try{const value=JSON.parse(localStorage.getItem(STORAGE)||'null');if(value&&['enabled','disabled'].includes(value.choice))return {choice:value.choice,seen:Array.isArray(value.seen)?value.seen.filter((id:unknown)=>typeof id==='string').slice(-100):[]};}catch{}
 return EMPTY;
}
function savePreference(value:Preference){try{localStorage.setItem(STORAGE,JSON.stringify(value));}catch{/* Private browsing must not prevent using the app. */}}

export function Onboarding({ready,welcomeAllowed,paused,step}:{ready:boolean;welcomeAllowed:boolean;paused:boolean;step:GuideStep|null}){
 const [preference,setPreference]=useState<Preference|null>(null),[introActive,setIntroActive]=useState(true),[activeId,setActiveId]=useState<string|null>(null),[geometry,setGeometry]=useState<Geometry|null>(null);
 const modal=useRef<HTMLDivElement>(null),tip=useRef<HTMLDivElement>(null),lastScroll=useRef('');
 const titleId=useId(),descriptionId=useId(),maskId=useId().replaceAll(':','');
 const stepId=step?.id,selector=step?.target;
 const welcome=ready&&welcomeAllowed&&!paused&&!introActive&&preference?.choice===null;
 const enabled=preference?.choice==='enabled';
 const eligible=Boolean(ready&&!paused&&!introActive&&enabled&&step&&(activeId===step.id||!preference?.seen.includes(step.id)));

 useEffect(()=>{
  let live=true;
  const introPending=()=>document.documentElement.dataset.criterionIntro==='pending'||Boolean(document.querySelector('.criterion-intro'));
  queueMicrotask(()=>{if(live){setPreference(readPreference());setIntroActive(introPending());}});
  const observer=new MutationObserver(()=>setIntroActive(introPending()));
  observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['data-criterion-intro']});
  const storage=(event:StorageEvent)=>{if(event.key===STORAGE){setPreference(readPreference());setActiveId(null);}};
  window.addEventListener('storage',storage);
  return()=>{live=false;observer.disconnect();window.removeEventListener('storage',storage);};
 },[]);

 const choose=useCallback((choice:'enabled'|'disabled')=>{
  setPreference(current=>{const next={choice,seen:current?.seen||[]};savePreference(next);return next;});
  setActiveId(null);lastScroll.current='';
 },[]);
 const dismiss=useCallback(()=>{
  if(stepId)setPreference(current=>{if(!current)return current;const next={...current,seen:[...new Set([...current.seen,stepId])].slice(-100)};savePreference(next);return next;});
  setActiveId(null);
 },[stepId]);
 const showCurrent=()=>{
  setPreference(current=>{const next:Preference={choice:'enabled',seen:(current?.seen||[]).filter(id=>id!==stepId)};savePreference(next);return next;});
  setActiveId(stepId||null);lastScroll.current='';
 };

 // The welcome is the only modal. Step hints never move keyboard focus or
 // intercept the highlighted action, especially payment and text input.
 useEffect(()=>{
  if(!welcome)return;
  const previous=document.activeElement,root=document.querySelector<HTMLElement>('.shell');
  const oldInert=root?.inert??false,overflow=document.body.style.overflow;
  if(root)root.inert=true;document.body.style.overflow='hidden';
  const frame=requestAnimationFrame(()=>modal.current?.querySelector<HTMLButtonElement>('button')?.focus({preventScroll:true}));
  const key=(event:KeyboardEvent)=>{
   if(event.key==='Escape'){event.preventDefault();choose('disabled');return;}
   if(event.key!=='Tab')return;
   const buttons=Array.from(modal.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')||[]);
   if(!buttons.length)return;
   const first=buttons[0],last=buttons[buttons.length-1];
   if(event.shiftKey&&(document.activeElement===first||!modal.current?.contains(document.activeElement))){event.preventDefault();last.focus();}
   else if(!event.shiftKey&&(document.activeElement===last||!modal.current?.contains(document.activeElement))){event.preventDefault();first.focus();}
  };
  window.addEventListener('keydown',key);
  return()=>{cancelAnimationFrame(frame);window.removeEventListener('keydown',key);document.body.style.overflow=overflow;if(root)root.inert=oldInert;if(previous instanceof HTMLElement&&previous!==document.body&&previous.isConnected)previous.focus({preventScroll:true});};
 },[welcome,choose]);

 useEffect(()=>{
  if(!eligible||!selector||!stepId)return;
  let target:HTMLElement|null=null,described:HTMLElement|null=null,frame=0,disposed=false,registered=false,oldDescription:string|null=null;
  const restoreDescription=()=>{if(described){if(oldDescription===null)described.removeAttribute('aria-describedby');else described.setAttribute('aria-describedby',oldDescription);}described=null;};
  const shown=()=>{
   setActiveId(stepId);
   setPreference(current=>{if(!current||current.seen.includes(stepId))return current;const next={...current,seen:[...current.seen,stepId].slice(-100)};savePreference(next);return next;});
  };
  const update=()=>{
   frame=0;if(disposed)return;
   target=Array.from(document.querySelectorAll<HTMLElement>(selector)).find(element=>{const rect=element.getBoundingClientRect(),style=getComputedStyle(element);return element.getClientRects().length>0&&rect.width>0&&rect.height>0&&rect.right>0&&rect.left<innerWidth&&style.visibility!=='hidden'&&style.display!=='none'&&!element.closest('[inert]');})||null;
   if(!target||!target.isConnected||target.getClientRects().length===0||getComputedStyle(target).visibility==='hidden'||target.closest('[inert]')){setGeometry(null);return;}
   let rect=target.getBoundingClientRect();
   const viewport=window.visualViewport,vw=viewport?.width||innerWidth,vh=viewport?.height||innerHeight,vx=viewport?.offsetLeft||0,vy=viewport?.offsetTop||0;
   const width=Math.min(360,vw-24),height=tip.current?.offsetHeight||210,padding=8,gap=14;
   const docked=rect.height>vh*.6;
   if(lastScroll.current!==stepId){
    lastScroll.current=stepId;
    if(rect.top<vy+12||rect.bottom>vy+vh-12){
     target.scrollIntoView({block:rect.height>vh-height-40?'start':'center',behavior:'auto'});
     rect=target.getBoundingClientRect();
    }
   }
   if(rect.bottom<=vy||rect.top>=vy+vh||rect.right<=vx||rect.left>=vx+vw){setGeometry(null);return;}
   const left=Math.max(vx+4,rect.left-padding),top=Math.max(vy+4,rect.top-padding),right=Math.min(vx+vw-4,rect.right+padding),bottom=Math.min(vy+vh-4,rect.bottom+padding);
   let tipLeft=Math.max(vx+12,Math.min(vx+vw-width-12,rect.left));
   let tipTop=bottom+gap;
   if(docked){tipLeft=vx+vw-width-12;tipTop=vy+vh-height-12;}
   else if(tipTop+height>vy+vh-12){
    if(top-height-gap>=vy+12)tipTop=top-height-gap;
    else if(rect.right+gap+width<vx+vw-12){tipLeft=rect.right+gap;tipTop=Math.max(vy+12,Math.min(vy+vh-height-12,top));}
    else if(rect.left-gap-width>vx+12){tipLeft=rect.left-gap-width;tipTop=Math.max(vy+12,Math.min(vy+vh-height-12,top));}
    else tipTop=vy+12;
   }
   setGeometry({stepId,left,top,width:right-left,height:Math.max(0,(docked?Math.min(bottom,tipTop-gap):bottom)-top),tipLeft,tipTop,viewportWidth:Math.max(innerWidth,vx+vw),viewportHeight:Math.max(innerHeight,vy+vh),docked,tipHeight:height});
   if(described!==target){restoreDescription();described=target;oldDescription=target.getAttribute('aria-describedby');target.setAttribute('aria-describedby',[oldDescription,descriptionId].filter(Boolean).join(' '));resize.observe(target);}
   if(!registered){registered=true;shown();}
  };
  const schedule=()=>{if(!frame)frame=requestAnimationFrame(update);};
  const interact=(event:Event)=>{if(target?.contains(event.target as Node)){dismiss();}};
  const key=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();dismiss();}};
  const resize=new ResizeObserver(schedule),changes=new MutationObserver(schedule);
  resize.observe(document.body);changes.observe(document.body,{childList:true,subtree:true});
  window.addEventListener('resize',schedule);window.addEventListener('scroll',schedule,true);
  window.visualViewport?.addEventListener('resize',schedule);window.visualViewport?.addEventListener('scroll',schedule);
  document.addEventListener('pointerdown',interact,true);document.addEventListener('focusin',interact,true);window.addEventListener('keydown',key);
  schedule();
  return()=>{disposed=true;cancelAnimationFrame(frame);resize.disconnect();changes.disconnect();window.removeEventListener('resize',schedule);window.removeEventListener('scroll',schedule,true);window.visualViewport?.removeEventListener('resize',schedule);window.visualViewport?.removeEventListener('scroll',schedule);document.removeEventListener('pointerdown',interact,true);document.removeEventListener('focusin',interact,true);window.removeEventListener('keydown',key);restoreDescription();};
 },[eligible,selector,stepId,descriptionId,dismiss]);

 if(!preference)return null;
 const hint=eligible&&geometry&&geometry.stepId===stepId&&step;
 return <>{createPortal(<>
  {welcome&&<div className="criterion-welcome-backdrop"><div ref={modal} className="criterion-welcome" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId}>
   <div className="welcome-brand" aria-hidden="true"><svg viewBox="0 0 40 40" fill="none"><path d="M28 10a14 14 0 1 0 0 20M11 16h20M11 24h20" stroke="currentColor" strokeWidth="2.3"/></svg><span>CRITERION<span>.</span></span></div>
   <h2 id={titleId}>Добро пожаловать в Критерион!</h2>
   <div id={descriptionId} className="welcome-copy"><p>Критерион это система создания юридических договоров, где ключевым является удобство пользователя и качественный результат.</p><p>Критерион разработан так, чтобы каждый мог подготовить качественный договор под свою договорённость с учётом требований законодательства и на основе проверенной методологии.</p><p>Расскажите о своей договорённости, а Критерион поможет уточнить условия и подготовить документ под вашу ситуацию.</p><p className="welcome-invitation">Впервые здесь? Включите подсказки — мы покажем, с чего начать и что делать на каждом шаге.</p></div>
   <div className="welcome-actions"><button className="guide-primary" onClick={()=>choose('enabled')}>Начать с подсказками</button><button className="guide-secondary" onClick={()=>choose('disabled')}>Разберусь самостоятельно</button></div>
  </div></div>}
  {hint&&<>{geometry.docked&&<div className="guide-scroll-space" style={{height:geometry.tipHeight+32}} aria-hidden="true"/>}<div className="criterion-guide-layer">
   <svg className="guide-dimmer" width={geometry.viewportWidth} height={geometry.viewportHeight} aria-hidden="true"><defs><mask id={maskId}><rect width="100%" height="100%" fill="white"/><rect x={geometry.left} y={geometry.top} width={geometry.width} height={geometry.height} rx="12" fill="black"/></mask></defs>{!geometry.docked&&<rect width="100%" height="100%" fill="#030911" fillOpacity=".72" mask={`url(#${maskId})`}/>}<rect x={geometry.left} y={geometry.top} width={geometry.width} height={geometry.height} rx="12" fill="none" stroke="#8bcdff" strokeWidth="2"/></svg>
   <div ref={tip} className={`criterion-guide-tip ${geometry.docked?'is-docked':''}`} style={{left:geometry.tipLeft,top:geometry.tipTop}} role="region" aria-label="Подсказка к текущему шагу"><div className="guide-tip-heading"><span><Sparkles size={15}/>СЛЕДУЮЩИЙ ШАГ</span><button className="guide-close" aria-label="Закрыть эту подсказку" onClick={dismiss}><X size={18}/></button></div><h3>{step.title}</h3><p id={descriptionId} aria-live="polite">{step.body}</p><div className="guide-tip-actions"><button className="guide-primary" onClick={dismiss}>Понятно</button><button className="guide-quiet" onClick={()=>choose('disabled')}>Отключить подсказки</button></div></div>
  </div></>}
 </>,document.body)}
  {ready&&!paused&&!introActive&&!welcome&&!hint&&<div className="criterion-guide-controls"><button className="guide-help" onClick={showCurrent}><CircleHelp size={18}/>{step?'Помочь с этим шагом':enabled?'Подсказки включены':'Включить подсказки'}</button>{enabled&&<button className="guide-help-stop" aria-label="Отключить подсказки" title="Отключить подсказки" onClick={()=>choose('disabled')}><X size={17}/></button>}</div>}
 </>;
}
