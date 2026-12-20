import {createHash} from 'node:crypto';
import {googleCalendar,googleConfig} from './google-calendar';
import {duration,gap,horizon,type Interval} from './schedule-rules';

export const googleMode=()=>process.env.CRITERION_CALENDAR_MODE==='google';

export function calendarHash(){
  const config=googleMode()&&googleConfig();
  return config?createHash('sha256').update(config.calendarId).digest('hex'):null;
}

// Cache the short-lived OAuth access token in the adapter, never in SQLite.
let provider:ReturnType<typeof googleCalendar>|undefined;
let fingerprint:string|undefined;
export function calendarClient(){
  const config=googleMode()&&googleConfig();
  if(!config)return;
  const key=createHash('sha256').update(JSON.stringify(config)).digest('hex');
  if(!provider||fingerprint!==key){
    provider=googleCalendar(config);
    fingerprint=key;
  }
  return provider;
}

// A read of the calendar only contains time intervals. A booking always does
// a second independent free/busy check, inside the durable event operation.
export async function googleHours():Promise<Interval[]|null>{
  const api=calendarClient();
  if(!api)return null;
  const now=Math.floor(Date.now()/1000)*1000;
  try{return await api.busy(now-duration-gap,now+horizon+2*duration+gap);}
  catch{return null;}
}
