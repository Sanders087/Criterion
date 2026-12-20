import {apiDefaults,apiRoute} from '../../../../../../lib/criterion/server';
import {orderActor} from '../../../../../../lib/criterion/order-review';
import {chatFile} from '../../../../../../lib/criterion/order-chat';

const path='/api/service-orders/[id]/attachments/[fileId]';
export const GET=apiRoute(path,async(req:Request,c:{params:Promise<{id:string;fileId:string}>})=>{
  const {id,fileId}=await c.params;
  const file=chatFile(id,await orderActor(req,id),fileId);
  const name=encodeURIComponent(file.name).replace(/['()*]/g,ch=>'%'+ch.charCodeAt(0).toString(16));
  const fallback=file.name.replace(/[^A-Za-z0-9._ -]/g,'_');
  return new Response(file.bytes as BodyInit,{headers:{
    'Content-Type':file.mime,'Content-Disposition':"attachment; filename=\""+fallback+"\"; filename*=UTF-8''"+name,
    'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox",
    'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer',
  }});
});
export const {POST,PUT,PATCH,DELETE,HEAD,OPTIONS}=apiDefaults(path,['GET']);
