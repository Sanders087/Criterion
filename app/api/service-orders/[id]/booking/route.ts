import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {orderActor} from '../../../../../lib/criterion/order-review';
import {validZone} from '../../../../../lib/criterion/schedule-rules';
import {visibleAvailability,bookConsultation,changeConsultation,syncConsultation} from '../../../../../lib/criterion/consultation-booking';

const path='/api/service-orders/[id]/booking';
type Context={params:Promise<{id:string}>};
const choice=z.object({
  slotId:z.string().uuid(),zone:z.string().max(100).refine(validZone),
  version:z.number().int().nonnegative().optional(),method:z.enum(['meet','teams','telemost','whatsapp','telegram']),requestId:z.string().uuid(),
}).strict();

export const GET=apiRoute(path,async(req:Request,c:Context)=>{
  const {id}=await c.params;
  return json(await visibleAvailability(id,await orderActor(req,id)));
});
export const POST=apiRoute(path,async(req:Request,c:Context)=>{
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const {id}=await c.params;
  const actor=await orderActor(req,id);
  const result=await bookConsultation(id,actor,choice.parse(await readBody(req)));
  return json(result,result.booking?.status==='pending'?202:200);
});
const mutation={version:z.number().int().nonnegative(),requestId:z.string().uuid()};
const change=z.discriminatedUnion('action',[
  z.object({...mutation,action:z.literal('sync')}).strict(),
  z.object({...mutation,action:z.literal('reschedule'),slotId:z.string().uuid()}).strict(),
  z.object({...mutation,action:z.enum(['cancel','no_show'])}).strict(),
]);
export const PATCH=apiRoute(path,async(req:Request,c:Context)=>{
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const {id}=await c.params;
  const actor=await orderActor(req,id);
  const input=change.parse(await readBody(req));
  const result=input.action==='sync'?await syncConsultation(id,actor,input.version):await changeConsultation(id,actor,input);
  return json(result,result.google?.sync==='pending'?202:200);
});
export const {PUT,DELETE,HEAD,OPTIONS}=apiDefaults(path,['GET','POST','PATCH']);
