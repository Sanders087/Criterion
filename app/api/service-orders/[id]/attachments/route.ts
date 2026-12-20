import {createHash} from 'node:crypto';
import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,json} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {orderActor} from '../../../../../lib/criterion/order-review';
import {conversation,postChat} from '../../../../../lib/criterion/order-chat';

const path='/api/service-orders/[id]/attachments';
const maxBytes=5*1024*1024;
const invalid=()=>new HttpError(400,'Выберите файл PDF, JPEG или PNG.');
const tooLarge=()=>new HttpError(413,'Выберите файл размером до 5 МБ.');
const fields=z.object({requestId:z.string().uuid(),text:z.string().trim().max(4000).default('')}).strict();
function validFormat(file:File,b:Buffer){
  if(file.type==='application/pdf' && /\.pdf$/i.test(file.name))
    return /^%PDF-\d\.\d/.test(b.subarray(0,8).toString('latin1')) && /%%EOF\s*$/.test(b.subarray(-128).toString('latin1'));
  if(file.type==='image/png' && /\.png$/i.test(file.name))
    return b.length>=45 && b.subarray(0,8).toString('hex')==='89504e470d0a1a0a' &&
      b.subarray(12,16).toString()==='IHDR' && b.subarray(-12).toString('hex')==='0000000049454e44ae426082';
  return file.type==='image/jpeg' && /\.jpe?g$/i.test(file.name) && b.length>=10 &&
    b.subarray(0,3).toString('hex')==='ffd8ff' && b.subarray(-2).toString('hex')==='ffd9';
}
async function boundedForm(req:Request){
  const type=req.headers.get('content-type')||'';
  if(!req.body||!/^multipart\/form-data\s*;/i.test(type))throw invalid();
  const limit=maxBytes+32768;
  if(Number(req.headers.get('content-length'))>limit)throw tooLarge();
  const reader=req.body.getReader(),chunks:Uint8Array[]=[];
  let size=0;
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.length;
      if(size>limit){await reader.cancel();throw tooLarge();}
      chunks.push(value);
    }
  }finally{reader.releaseLock()}
  try{return await new Response(Buffer.concat(chunks,size),{headers:{'content-type':type}}).formData();}
  catch{throw invalid()}
}
export const POST=apiRoute(path,async(req:Request,c:{params:Promise<{id:string}>})=>{
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const {id}=await c.params;
  const actor=await orderActor(req,id);
  const scope=conversation(id,actor);
  if(scope.side!=='reviewer'||!scope.access.review)throw new HttpError(403,'Вложение недоступно.');
  const form=await boundedForm(req);
  for(const name of form.keys()){
    if(!['requestId','text','file'].includes(name)||form.getAll(name).length!==1)throw invalid();
  }
  const file=form.get('file');
  if(!file || typeof file==='string' || !file.size || file.name.length>180 ||
    /[\\/\p{Cc}\p{Cf}]/u.test(file.name) || !file.name.isWellFormed())throw invalid();
  if(file.size>maxBytes)throw tooLarge();
  const data=fields.parse({requestId:form.get('requestId'),text:form.get('text')??''});
  const bytes=Buffer.from(await file.arrayBuffer());
  if(!validFormat(file,bytes))throw invalid();
  // Recheck the session after reading the body, then check the role inside the write transaction.
  if(await orderActor(req,id)!==actor)throw new HttpError(403,'Доступ к заказу изменился.');
  return json(postChat(id,actor,data.requestId,data.text,{
    name:file.name,mime:file.type,bytes,digest:createHash('sha256').update(bytes).digest('hex'),
  }));
});
export const {GET,PUT,PATCH,DELETE,HEAD,OPTIONS}=apiDefaults(path,['POST']);
