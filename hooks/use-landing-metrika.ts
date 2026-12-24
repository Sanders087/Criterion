'use client';
import {useLayoutEffect} from 'react';
import {isPublicLandingEntry, recordLanding, stopMetrikaRecording} from '../lib/criterion/metrika-client';
import {publicOrigin} from '../lib/criterion/landing-policy';

export {isPublicLandingEntry};

// Only called after the server and client have confirmed a public guest landing.
// Private screens replace this document, including while the SDK is loading.
function loadLandingClarity() {
  const home = publicOrigin + '/';
  if (performance.getEntriesByType('navigation')[0]?.name !== home || location.href !== home) return;
  if ('clarity' in window || document.getElementById('criterion-clarity')) return;
  const q: unknown[][] = [];
  Object.assign(window, {clarity: Object.assign((...args: unknown[]) => { q.push(args); }, {q})});
  const script = document.createElement('script');
  script.id = 'criterion-clarity';
  script.async = true;
  script.src = 'https://www.clarity.ms/tag/zvy6mfkhnv';
  script.referrerPolicy = 'no-referrer';
  document.head.appendChild(script);
}

export function useLandingMetrika(visible:boolean) {
  useLayoutEffect(()=>{
    if(!visible || !isPublicLandingEntry()) return;
    let active = true;
    void recordLanding(()=>active);
    loadLandingClarity();
    return ()=>{active=false;stopMetrikaRecording();};
  },[visible]);
}
