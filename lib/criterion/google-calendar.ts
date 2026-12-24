import {z} from 'zod';
import {duration,type Interval} from './schedule-rules.ts';

const calendarApi='https://www.googleapis.com/calendar/v3';
const refreshEndpoint='https://oauth2.googleapis.com/token';
const opaque=/^[a-f0-9]{32}$/;
const meetUrl=/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
const unavailable=()=>new Error('GOOGLE_CALENDAR_UNAVAILABLE');

function validCalendar(value:string){
  return /^[a-z0-9_+#@.-]{1,512}$/i.test(value)&&!/^(\.{1,2}|primary)$/i.test(value)&&!(value in Object.prototype);
}

// Use an explicit destination. Changing OAuth accounts must never silently
// switch the event writer to the new account's primary calendar.
export function googleConfig(source:Record<string,string|undefined>=process.env){
  const clientId=source.GOOGLE_CALENDAR_CLIENT_ID?.trim();
  const clientSecret=source.GOOGLE_CALENDAR_CLIENT_SECRET?.trim();
  const refreshToken=source.GOOGLE_CALENDAR_REFRESH_TOKEN?.trim();
  const calendarId=source.GOOGLE_CALENDAR_ID?.trim();
  if(!clientId||!clientSecret||!refreshToken||!calendarId||!validCalendar(calendarId))return null;
  if([clientId,clientSecret,refreshToken].some(s=>s.length>8192||!/^[!-~]+$/.test(s)))return null;
  const additional=source.GOOGLE_CALENDAR_BUSY_IDS?.trim();
  const others=additional?additional.split(',').map(id=>id.trim()):[];
  if(!others.every(validCalendar))return null;
  const busyIds=[...new Set(others)].filter(id=>id!==calendarId);
  if(busyIds.length>=50)return null;
  return {clientId,clientSecret,refreshToken,calendarId,busyIds};
}

export type GoogleEvent={
  id:string;start:number;end:number;etag:string;owned:boolean;
  meet:'none'|'pending'|'ready'|'failed';url:string|null;meetRequest:string|null;
  // Not an approved link. Only a prior binding to this event can validate it.
  unverifiedRoom?:string;
};

const instant=z.iso.datetime({offset:true}).transform(value=>Date.parse(value)).pipe(z.number().int());
const time=z.object({dateTime:instant});
const range=z.object({start:instant,end:instant}).refine(value=>value.end>value.start);
const freeBusy=z.object({
  timeMin:instant.optional(),timeMax:instant.optional(),
  calendars:z.record(z.string(),z.object({busy:z.array(range),errors:z.array(z.unknown()).max(0).optional()})),
});
const tokenSchema=z.object({
  access_token:z.string().regex(/^[!-~]{1,8192}$/),expires_in:z.number().int().positive(),
  token_type:z.string().regex(/^Bearer$/i).optional(),
});
const etagSchema=z.string().regex(/^[!-~]{1,512}$/).refine(tag=>tag!=='*'&&!tag.includes(','));
const eventSchema=z.object({
  id:z.string(),etag:etagSchema,start:time,end:time,status:z.literal('confirmed').optional(),
  extendedProperties:z.object({private:z.object({criterionEvent:z.string().optional()}).optional()}).optional(),
  hangoutLink:z.string().optional(),
  conferenceData:z.object({
    createRequest:z.object({requestId:z.string(),status:z.object({statusCode:z.string()}).optional()}).optional(),
    conferenceSolution:z.object({key:z.object({type:z.string()})}).optional(),
    entryPoints:z.array(z.object({entryPointType:z.string(),uri:z.string()})).optional(),
  }).optional(),
});

function readEvent(id:string,body:unknown):GoogleEvent|null{
  const header=z.object({id:z.string(),status:z.string().optional()}).parse(body);
  if(header.id!==id)throw unavailable();
  if(header.status==='cancelled')return null;
  const row=eventSchema.parse(body);
  const start=row.start.dateTime,end=row.end.dateTime;
  if(end<=start)throw unavailable();
  const owned=row.extendedProperties?.private?.criterionEvent===id;
  const event:GoogleEvent={id,start,end,etag:row.etag,owned,meet:'none',url:null,meetRequest:null};
  const data=row.conferenceData;
  if(!owned||(!data&&!row.hangoutLink))return event;
  const request=data?.createRequest;
  const status=request?.status?.statusCode;
  const kind=data?.conferenceSolution?.key.type;
  if(request&&opaque.test(request.requestId))event.meetRequest=request.requestId;
  const videos=data?.entryPoints?.filter(entry=>entry.entryPointType==='video')??[];
  const link=videos[0]?.uri??row.hangoutLink;
  const validLink=link&&meetUrl.test(link)&&videos.length<=1&&(!row.hangoutLink||link===row.hangoutLink);
  if(status==='pending')event.meet='pending';
  else if((status==='success'||!status)&&(!kind||kind==='hangoutsMeet')&&validLink&&event.meetRequest){
    event.url=link;
    event.meet='ready';
  }else{
    event.meet='failed';
    // Calendar can drop createRequest after a time-only PATCH.
    if(!request&&kind==='hangoutsMeet'&&validLink)event.unverifiedRoom=link;
  }
  return event;
}

function eventTime(start:number){
  return {start:{dateTime:new Date(start).toISOString()},end:{dateTime:new Date(start+duration).toISOString()}};
}

function conference(requestId:string){
  if(!opaque.test(requestId))throw unavailable();
  return {conferenceData:{createRequest:{requestId,conferenceSolutionKey:{type:'hangoutsMeet'}}}};
}

// Never expose URL, credentials, response text or upstream exceptions to logs.
async function safe<T>(work:()=>Promise<T>){
  try{return await work();}catch{throw unavailable();}
}
async function readJson(response:Response,limit:number):Promise<unknown>{
  if(!response.body)throw unavailable();
  const reader=response.body.getReader(),parts:Uint8Array[]=[];
  let size=0;
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>limit){await reader.cancel();throw unavailable();}
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts,size).toString('utf8'));
  }finally{reader.releaseLock();}
}

type GoogleConfig=NonNullable<ReturnType<typeof googleConfig>>;
const probeTitle='Проверка Criterion';
const probeMetadata=z.object({
  summary:z.literal(probeTitle),visibility:z.literal('private'),transparency:z.literal('transparent'),
  extendedProperties:z.object({private:z.object({criterionProbe:z.string(),criterionEvent:z.string()})}),
  attendees:z.array(z.unknown()).max(0).optional(),attendeesOmitted:z.literal(false).optional(),
  recurringEventId:z.never().optional(),recurrence:z.never().optional(),
});

export function googleCalendar(config:GoogleConfig,transport:typeof fetch=fetch){
  return makeCalendar(config,transport,false).api;
}

// A probe gets its own OAuth refresh and can only see, move and remove
// its marked synthetic event. It never uses the production token cache.
export function googleProbeCalendar(config:GoogleConfig,transport:typeof fetch=fetch){
  return makeCalendar(config,transport,true);
}

function makeCalendar(config:GoogleConfig,transport:typeof fetch,probe:boolean){
  const {clientId,clientSecret,refreshToken,calendarId,busyIds}=config;
  if(!validCalendar(calendarId))throw unavailable();
  const events='/calendars/'+encodeURIComponent(calendarId)+'/events';
  const eventPath=(id:string)=>{
    if(!opaque.test(id))throw unavailable();
    return events+'/'+id;
  };
  const options={cache:'no-store',redirect:'error'} as const;
  let token:{value:string;until:number}|undefined;
  let refreshing:Promise<string>|undefined;
  async function refresh(){
    const response=await transport(refreshEndpoint,{
      ...options,method:'POST',signal:AbortSignal.timeout(5000),
      headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({client_id:clientId,client_secret:clientSecret,
        refresh_token:refreshToken,grant_type:'refresh_token'}).toString(),
    });
    if(!response.ok){await response.body?.cancel();throw unavailable();}
    const parsed=tokenSchema.parse(await readJson(response,32_768));
    token={value:parsed.access_token,until:Date.now()+1000*(Math.min(3600,parsed.expires_in)-60)};
    return token.value;
  }
  async function accessToken(){
    if(token&&token.until>Date.now())return token.value;
    refreshing??=refresh().finally(()=>{refreshing=undefined;});
    return refreshing;
  }

  async function request(path:string,method:string,body?:object,etag?:string):Promise<unknown>{
    const conditional=method==='PATCH'||method==='DELETE'?{'If-Match':etagSchema.parse(etag)}:undefined;
    const value=await accessToken();
    const response=await transport(calendarApi+path,{
      ...options,method,signal:AbortSignal.timeout(6000),
      headers:{Authorization:'Bearer '+value,...conditional,...(body?{'Content-Type':'application/json'}:{})},
      body:body?JSON.stringify(body):undefined,
    });
    if(!response.ok){
      if(response.status===401&&token?.value===value)token=undefined;
      await response.body?.cancel();
      if(method==='GET'&&(response.status===404||response.status===410))return null;
      // Only a definitive rejection can release a probe without reconciliation.
      // Lost replies, conflicts and server errors still require a lookup by ID.
      if(probe&&method==='POST'&&path===events+write&&[400,401,403,404,422].includes(response.status))
        return 'rejected';
      throw unavailable();
    }
    if(method==='GET'||path==='/freeBusy'){
      const payload=await readJson(response,method==='GET'?65_536:2_097_152);
      if(payload===null)throw unavailable();
      return payload;
    }
    // Mutations are reconciled via events.get with the same stable ID.
    await response.body?.cancel();
  }

  const write='?sendUpdates=none&conferenceDataVersion=1&fields=id';
  const fields='id,status,etag,start,end,extendedProperties/private,hangoutLink,conferenceData'+
    (probe?',summary,transparency,visibility,attendees(id),attendeesOmitted,recurrence,recurringEventId':'');
  const api={
    busy:(from:number,to:number)=>safe(async():Promise<Interval[]>=>{
      if(!(from<to))throw unavailable();
      const ids=[calendarId,...busyIds];
      // Round outwards so a provider returning whole seconds cannot narrow the requested window.
      const timeMin=new Date(Math.floor(from/1000)*1000).toISOString();
      const timeMax=new Date(Math.ceil(to/1000)*1000).toISOString();
      const result=freeBusy.parse(await request('/freeBusy','POST',{timeMin,timeMax,items:ids.map(id=>({id}))}));
      if((result.timeMin!==undefined&&result.timeMin>from)||(result.timeMax!==undefined&&result.timeMax<to))
        throw unavailable();
      return ids.flatMap(id=>{
        const calendar=result.calendars[id];
        if(!calendar)throw unavailable();
        return calendar.busy;
      });
    }),
    get:(id:string)=>safe(async()=>{
      const data=await request(eventPath(id)+'?fields='+encodeURIComponent(fields),'GET');
      if(probe && data!==null && (data as {status?:string}).status!=='cancelled'){
        const meta=probeMetadata.parse(data).extendedProperties.private;
        if(meta.criterionProbe!==id||meta.criterionEvent!==id)throw unavailable();
      }
      return data===null?null:readEvent(id,data);
    }),
    insert:(id:string,start:number,meetRequest:string|null)=>safe(async()=>{
      eventPath(id);
      const result=await request(events+write,'POST',{
        id,summary:probe?probeTitle:'Консультация',visibility:'private',...eventTime(start),
        ...(probe?{transparency:'transparent',reminders:{useDefault:false}}:{}),
        extendedProperties:{private:{criterionEvent:id,...(probe?{criterionProbe:id}:{})}},
        ...(meetRequest===null?{}:conference(meetRequest)),
      });
      if(result==='rejected')return 'rejected' as const;
    }),
    move:(id:string,etag:string,start:number)=>safe(async()=>{
      await request(eventPath(id)+write,'PATCH',eventTime(start),etag);
    }),
    remove:(id:string,etag:string)=>safe(async()=>{
      await request(eventPath(id)+'?sendUpdates=none','DELETE',undefined,etag);
    }),
    retryMeet:(id:string,etag:string,meetRequest:string)=>safe(async()=>{
      await request(eventPath(id)+write,'PATCH',conference(meetRequest),etag);
    }),
  };
  return {api,authorize:()=>safe(async()=>{await accessToken();})};
}
