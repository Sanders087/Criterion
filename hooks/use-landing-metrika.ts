'use client';

import {useEffect, useRef} from 'react';

const counterId = 114907959;
const home = 'https://criterion.andreyvitko.com/';
const tagUrl = 'https://mc.yandex.ru/metrika/tag.js';

type Metrika = (id: number, method: 'init' | 'hit' | 'destruct', ...args: unknown[]) => void;
declare global {
  interface Window { ym?: Metrika }
}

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

let library: Promise<void> | undefined;
function loadLibrary() {
  if (!library) {
    library = new Promise<void>((resolve, reject) => {
      if (!window.ym) {
        const queue: unknown[][] = [];
        window.ym = Object.assign((...args: unknown[]) => { queue.push(args); }, {a:queue, l:Date.now()});
      }
      const script = document.createElement('script');
      script.async = true;
      script.src = tagUrl;
      script.referrerPolicy = 'no-referrer';
      script.onload = () => resolve();
      script.onerror = () => { library = undefined; script.remove(); reject(new Error('Metrika unavailable')); };
      document.head.append(script);
    });
  }
  return library;
}

export function useLandingMetrika(visible: boolean) {
  const reported = useRef(false);
  useEffect(() => {
    if (!visible || !isPublicLandingEntry()) return;
    let active = true;
    let initialized = false;
    void loadLibrary().then(() => {
      if (!active || !isPublicLandingEntry() || !window.ym) return;
      const sourceOrigin = document.referrer ? new URL(document.referrer).origin + '/' : '';
      const record = canRecordLanding();
      // The SDK uses different spellings for initialization and a page view.
      window.ym(counterId, 'init', {
        defer: true,
        url: home,
        referrer: sourceOrigin,
        sendTitle: false,
        webvisor: record,
        clickmap: record,
        trackLinks: false,
        trackHash: false,
        accurateTrackBounce: false,
        disableYtm: true,
      });
      initialized = true;
      if (!reported.current) {
        window.ym(counterId, 'hit', home, {referer: sourceOrigin, title: 'Criterion'});
        reported.current = true;
      }
    }).catch(() => { /* The landing page also works with tracking protection enabled. */ });
    return () => {
      active = false;
      if (initialized) window.ym?.(counterId,'destruct');
    };
  }, [visible]);
}
