'use client';
import { cleanLanding, cleanReferrer, publicOrigin } from './landing-policy';

export const counterId = 114907959;
type Metrika = ((id:number,method:string,...args:unknown[])=>void) & {a?:unknown[][];l?:number};
declare global { interface Window { ym?:Metrika } }
let library:Promise<void>|undefined;
let recording=false;

// Every transition from a recording document to a form must replace the entire
// document. Both the initial URL and the current URL must be eligible.
export function isPublicLandingEntry() {
  const entry = performance.getEntriesByType('navigation')[0];
  if (!entry || !cleanReferrer(document.referrer)) return false;
  return [new URL(entry.name),new URL(location.href)].every(url=>
    url.origin===publicOrigin && cleanLanding(url));
}

function load() {
  if (!library) library = new Promise<void>((resolve,reject)=>{
    if(!window.ym) {
      const queue:unknown[][]=[];
      window.ym=Object.assign((...args:unknown[])=>{queue.push(args)},{a:queue,l:Date.now()});
    }
    const script=document.createElement('script');
    script.async=true;
    script.src='https://mc.yandex.ru/metrika/tag.js';
    script.referrerPolicy='no-referrer';
    script.onload=()=>resolve();
    script.onerror=()=>{library=undefined;script.remove();reject(new Error('Tracking unavailable'));};
    document.head.append(script);
  });
  return library;
}

export function stopMetrikaRecording() {
  if (recording) {
    window.ym?.(counterId,'destruct');
    recording=false;
  }
}

export async function recordLanding(isActive:()=>boolean) {
  if (!isActive() || !isPublicLandingEntry()) return;
  try {
    await load();
    if (!isActive() || !isPublicLandingEntry() || recording) return;
    const referrer = document.referrer ? new URL(document.referrer).origin+'/' : '';
    const url = publicOrigin+'/';
    window.ym?.(counterId,'init',{defer:true,url,referrer,sendTitle:false,webvisor:true,
      clickmap:true,trackLinks:false,trackHash:false,accurateTrackBounce:true,disableYtm:true});
    recording=true;
    window.ym?.(counterId,'hit',url,{referer:referrer,title:'Criterion'});
  } catch { /* Loading the home page does not depend on analytics. */ }
}
