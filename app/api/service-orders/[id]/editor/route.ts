import {apiDefaults,apiRoute,HttpError,identity,json,parseBodyJson} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {draftInput,editAccess,loadEditor,saveEditor} from '../../../../../lib/criterion/review-editor';

type Context={params:Promise<{id:string}>};
const path='/api/service-orders/[id]/editor';

export const GET=apiRoute(path,async(_req:Request,c:Context)=>{
  const {id}=await c.params;
  return json(loadEditor(id,(await identity()).userId));
});

// 30 saved sections can exceed the normal JSON limit in UTF-8. Bound the
// stream even if a proxy removed Content-Length, before decoding it.
async function draftBody(req:Request){
  if(!req.body || req.headers.get('content-type')?.split(';')[0].trim()!=='application/json')
    throw new HttpError(415,'Ожидается JSON.');
  const maxBytes=2*1024*1024;
  const tooLarge=()=>new HttpError(413,'Текст договора слишком большой.');
  if(Number(req.headers.get('content-length'))>maxBytes)throw tooLarge();
  const reader=req.body.getReader(), chunks:Uint8Array[]=[];
  let size=0;
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.length;
      if(size>maxBytes){await reader.cancel();throw tooLarge();}
      chunks.push(value);
    }
  }finally{reader.releaseLock()}
  return draftInput.parse(parseBodyJson(Buffer.concat(chunks).toString('utf8')));
}
export const PATCH=apiRoute(path,async(req:Request,c:Context)=>{
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const {id}=await c.params,actor=(await identity()).userId;
  editAccess(id,actor);
  const draft=await draftBody(req);
  if((await identity()).userId!==actor)throw new HttpError(403,'Доступ изменился.');
  return json(saveEditor(id,actor,draft));
});
export const {POST,PUT,DELETE,HEAD,OPTIONS}=apiDefaults(path,['GET','PATCH']);
