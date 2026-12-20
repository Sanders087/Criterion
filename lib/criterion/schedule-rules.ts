export const minute=60_000, duration=60*minute, gap=30*minute;
export const notice=24*duration, horizon=14*notice;
export function bookable(start:number,now:number) {
  return Number.isSafeInteger(start) && start%minute===0 && start>=now+notice && start<=now+horizon;
}
export type Interval={start:number;end:number};
export function conflicts(start:number,busy:Interval[]) {
  return busy.some(event=>event.start<start+duration+gap && event.end>start-gap);
}

export function validZone(zone:string) {
  if(!/^[A-Za-z][A-Za-z0-9._+\-/]{0,99}$/.test(zone))return false;
  try { new Intl.DateTimeFormat('ru-RU',{timeZone:zone}); return true; }
  catch { return false; }
}

// The simulation must never depend on an incoming Host or forwarded header.
export function localCalendar(mode?:string,publicUrl?:string) {
  if(mode!=='mock'||!publicUrl)return false;
  try {
    const url=new URL(publicUrl);
    return ['http:','https:'].includes(url.protocol) && !url.username && !url.password &&
      ['localhost','127.0.0.1','[::1]','criterion.test'].includes(url.hostname);
  }catch{return false;}
}

export function changeRights(status:string,start:number,now:number,reviewer:boolean){
  const scheduled=status==='scheduled';
  const selfService=scheduled && start-now>=notice;
  return {canReschedule:reviewer?scheduled:selfService,canCancel:!reviewer&&selfService};
}

// A missed appointment keeps its calendar entry. Only committing a new time
// consumes the first free move. Subsequent absences need a reviewer decision.
export function appointmentRights(status:string,start:number,now:number,reviewer:boolean,noShowCount:number){
  const basic=changeRights(status,start,now,reviewer);
  const freeRescheduleAvailable=status==='no_show' && noShowCount===1;
  return {...basic,noShowCount,freeRescheduleAvailable,
    canMarkNoShow:reviewer && status==='scheduled' && now>=start+15*minute,
    canReschedule:basic.canReschedule || freeRescheduleAvailable || (reviewer && status==='manual_review')};
}
