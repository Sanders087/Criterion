import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {orderActor} from '../../../../../lib/criterion/order-review';
import {readChat,markRead,postChat} from '../../../../../lib/criterion/order-chat';

const path='/api/service-orders/[id]/messages';
type Context={params:Promise<{id:string}>};
const item=z.object({text:z.string().trim().min(1).max(4000),requestId:z.string().uuid()}).strict();
const page=z.object({version:z.coerce.number().int().nonnegative().optional(),before:z.coerce.number().int().positive().optional(),after:z.coerce.number().int().nonnegative().optional()})
  .strict().refine(c=>c.before===undefined||c.after===undefined);
function check(req:Request){
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
}
export const GET=apiRoute(path,async(req:Request,c:Context)=>{
  const {id}=await c.params;
  const cursor=page.parse(Object.fromEntries(new URL(req.url).searchParams));
  return json(readChat(id,await orderActor(req,id),cursor));
});
export const POST=apiRoute(path,async(req:Request,c:Context)=>{
  check(req);
  const {id}=await c.params;
  const data=item.parse(await readBody(req));
  return json(postChat(id,await orderActor(req,id),data.requestId,data.text));
});
export const PATCH=apiRoute(path,async(req:Request,c:Context)=>{
  check(req);
  const {id}=await c.params;
  const data=z.object({readThrough:z.number().int().positive()}).strict().parse(await readBody(req));
  markRead(id,await orderActor(req,id),data.readThrough);
  return json({ok:true});
});
export const {PUT,DELETE,HEAD,OPTIONS}=apiDefaults(path,['GET','POST','PATCH']);
