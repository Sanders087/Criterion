import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {orderActor} from '../../../../../lib/criterion/order-review';
import {validZone} from '../../../../../lib/criterion/schedule-rules';
import {availability,bookConsultation} from '../../../../../lib/criterion/consultation-booking';

const path='/api/service-orders/[id]/booking';
type Context={params:Promise<{id:string}>};
const choice=z.object({
  slotId:z.string().uuid(),zone:z.string().max(100).refine(validZone),
  method:z.enum(['meet','teams','telemost','whatsapp','telegram']),requestId:z.string().uuid(),
}).strict();

export const GET=apiRoute(path,async(req:Request,c:Context)=>{
  const {id}=await c.params;
  return json(availability(id,await orderActor(req,id)));
});
export const POST=apiRoute(path,async(req:Request,c:Context)=>{
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const {id}=await c.params;
  const actor=await orderActor(req,id);
  const result=await bookConsultation(id,actor,choice.parse(await readBody(req)));
  return json(result,result.booking?.status==='pending'?202:200);
});
export const {PUT,DELETE,PATCH,HEAD,OPTIONS}=apiDefaults(path,['GET','POST']);
