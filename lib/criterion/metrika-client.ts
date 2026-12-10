'use client';
export const counterId=114907959;
const origin='https://criterion.andreyvitko.com';
export type MetricPage='home'|'documents'|'document'|'interview'|'packages'|'editor'|'auth';
type Goal='registration_complete'|'contract_created'|'checkout_started';
type Metrika=((id:number,method:string,...args:unknown[])=>void)&{a?:unknown[][];l?:number};
declare global{interface Window{ym?:Metrika}}
let library:Promise<void>|undefined;
let initialized=false,recording=false,lastPage='';
const goals=new Set<string>();
const enabled=()=>typeof window!=='undefined'&&location.origin===origin&&!location.pathname.startsWith('/admin');
function load(){
 if(!library)library=new Promise<void>((resolve,reject)=>{
  if(!window.ym){const queue:unknown[][]=[];window.ym=Object.assign((...args:unknown[])=>{queue.push(args)},{a:queue,l:Date.now()});}
  const script=document.createElement('script');script.async=true;script.src='https://mc.yandex.ru/metrika/tag.js';script.referrerPolicy='no-referrer';
  script.onload=()=>resolve();script.onerror=()=>{library=undefined;script.remove();reject(new Error('Tracking unavailable'))};document.head.append(script);
 });return library;
}
function init(webvisor:boolean){
 if(initialized&&recording===webvisor)return;
 if(initialized)window.ym?.(counterId,'destruct');
 let referrer='';try{referrer=document.referrer?new URL(document.referrer).origin+'/':''}catch{}
 window.ym?.(counterId,'init',{defer:true,url:origin+'/',referrer,sendTitle:false,webvisor,clickmap:webvisor,trackLinks:false,trackHash:false,accurateTrackBounce:true,disableYtm:true});
 initialized=true;recording=webvisor;
}
export function stopMetrikaRecording(){if(recording){window.ym?.(counterId,'destruct');initialized=false;recording=false;}}
export async function metricPage(page:MetricPage,webvisor=false,isActive:()=>boolean=()=>true){
 if(!enabled())return;
 try{await load();if(!isActive())return;init(webvisor);const url=origin+(page==='home'?'/':'/analytics/'+page);if(lastPage!==url){window.ym?.(counterId,'hit',url,{referer:document.referrer?new URL(document.referrer).origin+'/':'',title:'Criterion'});lastPage=url;}}catch{}
}
// Keys deduplicate locally and never leave the browser.
export async function metricGoal(goal:Goal,key:string){
 if(!enabled())return;
 const id=goal+':'+key;if(goals.has(id))return;goals.add(id);
 try{await Promise.race([load(),new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('Timeout')),1500))]);init(false);
 await new Promise<void>(resolve=>{const timer=setTimeout(resolve,500);window.ym?.(counterId,'reachGoal',goal,{},()=>{clearTimeout(timer);resolve()});});
 }catch{goals.delete(id)}
}
