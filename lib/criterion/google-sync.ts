import type {GoogleEvent,googleCalendar} from './google-calendar.ts';
import {bookable,conflicts,duration,gap} from './schedule-rules.ts';

type Calendar=ReturnType<typeof googleCalendar>;
export type CalendarTask={
  eventId:string;
  action:'create'|'move'|'cancel'|'check'|'meet'|'refund';
  start:number;
  target:number|null;
  meetRequest:string|null;
  sent:boolean;
  previouslyVerified?:(url:string)=>boolean;
};
export type CalendarResult=
  | {status:'confirmed';meet:GoogleEvent['meet'];url:string|null}
  | {status:'cancelled'|'busy'|'conflict'|'unknown'};

const conflict={status:'conflict'} as const;
const unknown={status:'unknown'} as const;
const exact=(event:GoogleEvent,start:number)=>event.start===start&&event.end===start+duration;

function confirmed(task:CalendarTask,event:GoogleEvent):CalendarResult{
  if(!task.meetRequest)return {status:'confirmed',meet:'none',url:null};
  // The caller already checked event ownership, ID and exact times. Never learn
  // a new room without a matching request, even on a previously verified event.
  if((task.action==='move'||task.action==='check')&&event.meetRequest===null&&
      event.unverifiedRoom&&task.previouslyVerified?.(event.unverifiedRoom)){
    return {status:'confirmed',meet:'ready',url:event.unverifiedRoom};
  }
  // A copied conference or a response to an earlier request must never
  // become a private meeting link for this reservation.
  if(event.meetRequest!==task.meetRequest||event.meet==='none'||(event.meet==='ready'&&!event.url))
    return {status:'confirmed',meet:'failed',url:null};
  return {status:'confirmed',meet:event.meet,url:event.meet==='ready'?event.url:null};
}

// Called without a SQLite transaction. Before every mutation persist intent
// and recheck the lease, ownership, access and the target reservation locally.
// A lost response is resolved by reading the same event, never by changing ID.
export async function syncGoogleEvent(api:Calendar,task:CalendarTask,beforeWrite:()=>boolean):Promise<CalendarResult>{
  const {eventId:id,action,start,target,meetRequest}=task;
  const read=async()=>{
    const event=await api.get(id);
    if(event&&(!event.owned||event.id!==id||!event.etag))return 'foreign';
    return event;
  };
  try{
    const event=await read();
    if(event==='foreign')return conflict;
    if(action==='cancel'||action==='refund'){
      // A 404 can also mean access was revoked. Require a working calendar.
      if(event){
        if(!exact(event,start)&&(action!=='refund'||target===null||!exact(event,target)))return conflict;
        if(!beforeWrite())return unknown;
        await api.remove(id,event.etag);
        if(await read())return unknown;
      }
      await api.busy(start,start+duration);
      return {status:'cancelled'};
    }
    if(action==='meet'||action==='check'){
      if(!event||!exact(event,start))return conflict;
      if(action==='check'||event.meetRequest===meetRequest)return confirmed(task,event);
      if(!meetRequest||!beforeWrite())return unknown;
      await api.retryMeet(id,event.etag,meetRequest);
    }else{
      const desired=action==='move'?target:start;
      if(desired===null)return conflict;
      if(event&&exact(event,desired))return confirmed(task,event);
      if(action==='create'?!!event:!event||!exact(event,start))return conflict;
      const busy=await api.busy(desired-gap,desired+duration+gap);
      // A busy window with a missing event may still be our own lost
      // write. Keep its hold. A vacant but expired candidate can be released.
      if(conflicts(desired,busy))return task.sent?conflict:{status:'busy'};
      if(!bookable(desired,Date.now()))return {status:'busy'};
      if(!beforeWrite())return unknown;
      if(event)await api.move(id,event.etag,desired);
      else await api.insert(id,desired,meetRequest);
    }
    const after=await read();
    if(!after)return unknown;
    if(after==='foreign')return conflict;
    if(!exact(after,action==='move'?target!:start))return unknown;
    if(action==='meet'&&after.meetRequest!==meetRequest)return unknown;
    return confirmed(task,after);
  }catch{
    // Do not leak OAuth, provider errors or conference data into diagnostics.
    return unknown;
  }
}
