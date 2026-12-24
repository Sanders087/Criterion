import {randomUUID} from 'node:crypto';

// Network boundary for createTestApp. Only synthetic configuration is accepted.
export const bindingsGoogle={
  CRITERION_CALENDAR_MODE:'google',
  GOOGLE_CALENDAR_CLIENT_ID:'criterion-fixture.apps.googleusercontent.com',
  GOOGLE_CALENDAR_CLIENT_SECRET:'FAKE_CALENDAR_CLIENT_SECRET',
  GOOGLE_CALENDAR_REFRESH_TOKEN:'FAKE_CALENDAR_REFRESH_TOKEN',
  GOOGLE_CALENDAR_ID:'consultations@example.test',
  GOOGLE_CALENDAR_BUSY_IDS:'extra@example.test',
};
const access='FAKE_CALENDAR_ACCESS';
const base='/calendar/v3/calendars/'+encodeURIComponent(bindingsGoogle.GOOGLE_CALENDAR_ID)+'/events';
const json=(value,status=200)=>({status,body:JSON.stringify(value),headers:{'content-type':'application/json'}});
const error=status=>json({error:'SYNTHETIC_PROVIDER_ERROR'},status);
const iso=at=>new Date(at).toISOString();
const timeout=()=>new DOMException('Simulated Google timeout','TimeoutError');

export function calendarFake(){
  let version=0;
  const stamp=()=>'"revision-'+(++version)+'"';
  const google={
    offline:false,pending:false,failMeet:false,lostWrite:false,conflict:false,reviseBeforePatch:false,
    busy:[],events:new Map(),requests:[],mail:[],url:'https://meet.google.com/abc-defg-hij',
    dispatch(req){
      google.requests.push(req);
      const {method,headers,body}=req;
      const url=new URL(req.url);
      if(method==='POST'&&url.href==='https://api.resend.com/emails'){
        google.mail.push(JSON.parse(body));
        return json({id:randomUUID()});
      }
      if(google.offline)throw timeout();
      if(method==='POST'&&url.href==='https://oauth2.googleapis.com/token'){
        const data=new URLSearchParams(body);
        if(data.get('client_id')!==bindingsGoogle.GOOGLE_CALENDAR_CLIENT_ID||
          data.get('client_secret')!==bindingsGoogle.GOOGLE_CALENDAR_CLIENT_SECRET||
          data.get('refresh_token')!==bindingsGoogle.GOOGLE_CALENDAR_REFRESH_TOKEN||
          data.get('grant_type')!=='refresh_token')return error(401);
        return json({access_token:access,token_type:'Bearer',expires_in:3600});
      }
      if(url.origin!=='https://www.googleapis.com'||headers.authorization!=='Bearer '+access)
        throw new Error('Unexpected request in Google fixture');
      if(url.pathname==='/calendar/v3/freeBusy'&&method==='POST'){
        const {items,timeMin,timeMax}=JSON.parse(body);
        const calendars={};
        for(const {id} of items){
          let list;
          if(id===bindingsGoogle.GOOGLE_CALENDAR_ID){
            list=[...google.events.values()].map(row=>({start:Date.parse(row.start.dateTime),end:Date.parse(row.end.dateTime)}));
          }else if(id===bindingsGoogle.GOOGLE_CALENDAR_BUSY_IDS)list=google.busy;
          else return error(400);
          calendars[id]={busy:list.filter(b=>b.start<Date.parse(timeMax)&&b.end>Date.parse(timeMin))
            .map(b=>({start:iso(b.start),end:iso(b.end)}))};
        }
        return json({timeMin,timeMax,calendars});
      }
      const insert=method==='POST'&&url.pathname===base;
      if(!insert&&!url.pathname.startsWith(base+'/'))return error(404);
      const data=body?JSON.parse(body):{};
      const id=insert?data.id:url.pathname.slice(base.length+1);
      const prior=google.events.get(id);
      if(!prior&&!insert)return error(404);
      if(method==='GET'){
        const request=prior.conferenceData?.createRequest;
        if(request?.status?.statusCode==='pending'&&!google.pending){
          applyMeet(prior,request);
          prior.etag=stamp();
        }
        const result=structuredClone(prior);
        if(google.conflict)for(const key of ['start','end'])
          result[key].dateTime=iso(Date.parse(result[key].dateTime)+3_600_000);
        return json(result);
      }
      if(insert&&prior)return error(409);
      if(method==='PATCH'&&google.reviseBeforePatch){
        google.reviseBeforePatch=false;
        prior.etag=stamp();
      }
      if(!insert&&headers['if-match']!==prior.etag)return error(412);
      if(url.searchParams.get('sendUpdates')!=='none')return error(400);
      if(method==='DELETE')google.events.delete(id);
      else if(insert||method==='PATCH'){
        if(url.searchParams.get('conferenceDataVersion')!=='1')return error(400);
        const row={...prior,...data,id,etag:stamp(),status:'confirmed'};
        if(data.conferenceData?.createRequest)applyMeet(row,data.conferenceData.createRequest);
        google.events.set(id,row);
      }else return error(405);
      // The write committed, but the application did not receive the response.
      if(google.lostWrite){google.lostWrite=false;throw timeout();}
      return method==='DELETE'?{status:204,body:null}:json({id});
    },
  };
  function applyMeet(event,request){
    const statusCode=google.failMeet?'failure':google.pending?'pending':'success';
    delete event.hangoutLink;
    event.conferenceData={createRequest:{...request,status:{statusCode}}};
    if(statusCode==='success'){
      event.hangoutLink=google.url;
      event.conferenceData.conferenceSolution={key:{type:'hangoutsMeet'}};
      event.conferenceData.entryPoints=[{entryPointType:'video',uri:google.url}];
    }
  }
  return google;
}
