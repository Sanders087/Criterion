'use client';
import {useLayoutEffect} from 'react';
import {isPublicLandingEntry, recordLanding, stopMetrikaRecording} from '../lib/criterion/metrika-client';

export {isPublicLandingEntry};

export function useLandingMetrika(visible:boolean) {
  useLayoutEffect(()=>{
    if(!visible || !isPublicLandingEntry()) return;
    let active = true;
    void recordLanding(()=>active);
    return ()=>{active=false;stopMetrikaRecording();};
  },[visible]);
}
