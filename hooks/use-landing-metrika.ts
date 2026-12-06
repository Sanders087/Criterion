'use client';

import {useEffect, useRef} from 'react';

const counterId = 114907959;
const home = 'https://criterion.andreyvitko.com/';
const tagUrl = 'https://mc.yandex.ru/metrika/tag.js';

type Metrika = (id: number, method: 'init' | 'hit' | 'destruct', ...args: unknown[]) => void;
declare global {
  interface Window { ym?: Metrika }
}

function publicLanding() {
  const url = new URL(window.location.href);
  if (url.origin + url.pathname !== home || url.hash) return false;
  for (const [key, value] of url.searchParams) {
    if (key === '_ym_debug' && ['0','1','2'].includes(value)) continue;
    if (!['utm_source','utm_medium','utm_campaign','utm_term','utm_content','yclid'].includes(key)) return false;
  }
  return true;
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
    if (!visible || !publicLanding()) return;
    let active = true;
    let initialized = false;
    void loadLibrary().then(() => {
      if (!active || !publicLanding() || !window.ym) return;
      const sourceOrigin = document.referrer ? new URL(document.referrer).origin + '/' : '';
      // The SDK uses different spellings for initialization and a page view.
      window.ym(counterId, 'init', {
        defer: true,
        url: home,
        referrer: sourceOrigin,
        sendTitle: false,
        webvisor: false,
        clickmap: false,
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
