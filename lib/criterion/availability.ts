import {duration,gap,minute,notice,horizon} from './schedule-rules.ts';

export type WeeklyRange={day:number;from:string;to:string};
export type SchedulePlan={version:number;weekly:WeeklyRange[];closedDates:string[]};
export type BatchItem={
  start:number;
  state:'available'|'published'|'busy'|'closed'|'withdrawn'|'overlap'|'outside'|'added';
};

// Bangkok uses UTC+07:00 year round. Never let the browser or server's local
// time zone change the days of a weekly publication or date exception.
const bangkokOffset=7*duration;
export const bangkokDate=(ms:number)=>new Date(ms+bangkokOffset).toISOString().slice(0,10);
export const dayMs=24*duration;

function midnight(date:string) {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return NaN;
  const ms=Date.parse(date+'T00:00:00+07:00');
  return Number.isFinite(ms)&&bangkokDate(ms)===date?ms:NaN;
}

function clock(value:string) {
  if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(value))return NaN;
  return Number(value.slice(0,2))*duration+Number(value.slice(3))*minute;
}

export function intervalStarts(date:string,from:string,to:string):number[] {
  const day=midnight(date),start=clock(from),end=to==='24:00'?dayMs:clock(to);
  if(!Number.isFinite(day))return [];
  const values:number[]=[];
  for(let t=start;t+duration<=end;t+=duration+gap)values.push(day+t);
  return values;
}

// Ensure all proposed windows are usable, also across Sunday/Monday midnight.
export function weeklyValid(ranges:WeeklyRange[]) {
  const week=7*dayMs;
  const windows=ranges.map(({day,from,to})=>{
    const start=(day-1)*dayMs+clock(from);
    const end=(day-1)*dayMs+(to==='24:00'?dayMs:clock(to));
    const count=Math.floor((end-start+gap)/(duration+gap));
    return {start,end,next:start+count*(duration+gap),day};
  }).sort((a,b)=>a.start-b.start);
  return windows.every(({day,start,end,next},i)=>{
    const following=i+1<windows.length?windows[i+1].start:windows[0].start+week;
    return Number.isInteger(day)&&day>=1&&day<=7&&end>=start+duration&&Math.max(next,end)<=following;
  });
}

export function validException(date:string,now:number) {
  return Number.isFinite(midnight(date))&&date>=bangkokDate(now)&&date<=bangkokDate(now+365*dayMs);
}

export function recurringStarts(weekly:WeeklyRange[],now:number) {
  if(!weekly.length)return [];
  const first=midnight(bangkokDate(now+notice)),last=now+horizon;
  const starts:number[]=[];
  for(let t=first;t<=last;t+=dayMs) {
    const date=bangkokDate(t),weekday=new Date(t+bangkokOffset).getUTCDay()||7;
    for(const range of weekly)if(range.day===weekday){
      for(const start of intervalStarts(date,range.from,range.to)){
        if(start>=now+notice&&start<=last)starts.push(start);
      }
    }
  }
  return starts.sort((a,b)=>a-b);
}
