'use client';
import {useLayoutEffect} from 'react';
import {metricPage,stopMetrikaRecording,type MetricPage} from '../lib/criterion/metrika-client';
export function useMetrika(page:MetricPage,publicLanding=false,ready=true){
 useLayoutEffect(()=>{if(!ready)return;let active=true;void metricPage(page,publicLanding,()=>active);return()=>{active=false;stopMetrikaRecording()};},[page,publicLanding,ready]);
}
