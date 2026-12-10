'use client';
import {useLayoutEffect} from 'react';
import {metricPage,stopMetrikaRecording,type MetricPage} from '../lib/criterion/metrika-client';
const home='https://criterion.andreyvitko.com/';
function publicLanding(url: URL) {
  if (url.origin + url.pathname !== home || url.hash) return false;
  for (const [key, value] of url.searchParams) {
    if (key === '_ym_debug' && ['0','1','2'].includes(value)) continue;
    if (!['utm_source','utm_medium','utm_campaign','utm_term','utm_content','yclid'].includes(key)) return false;
  }
  return true;
}

// A soft navigation can change the address while retaining a private document.
// Only a browser navigation that originally opened the public landing is eligible.
export function isPublicLandingEntry() {
  const entry = performance.getEntriesByType('navigation')[0];
  return Boolean(entry && publicLanding(new URL(entry.name)) && publicLanding(new URL(location.href)));
}

function canRecordLanding() {
  const referrer = document.referrer ? new URL(document.referrer) : null;
  const entry = performance.getEntriesByType('navigation')[0];
  const clean = (url: URL) => [...url.searchParams.keys()].every(key => key === '_ym_debug');
  // Session Replay can inspect the original document URL independently of hit().
  return Boolean(entry && clean(new URL(entry.name)) && clean(new URL(location.href)) &&
    (!referrer || (referrer.pathname === '/' && !referrer.search && !referrer.hash)));
}


export function useLandingMetrika(visible:boolean){
 useLayoutEffect(()=>{if(!visible||!isPublicLandingEntry())return;let active=true;
 void metricPage('home',canRecordLanding(),()=>active&&isPublicLandingEntry());
 return()=>{active=false;stopMetrikaRecording()};},[visible]);
}
export function useMetrika(page:MetricPage,publicLanding=false,ready=true){
 useLayoutEffect(()=>{if(!ready)return;let active=true;void metricPage(page,publicLanding,()=>active);return()=>{active=false;stopMetrikaRecording()};},[page,publicLanding,ready]);
}
