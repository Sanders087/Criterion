import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {getServiceOrder,presentOrder} from '../../../../../lib/criterion/service-orders';
import {getReview,orderActor,submitReview,startReview} from '../../../../../lib/criterion/order-review';

const path='/api/service-orders/[id]/review';
type Context={params:Promise<{id:string}>};
const choice=z.object({number:z.number().int().positive(),revision:z.number().int().nonnegative(),requestId:z.string().uuid()}).strict();
function verify(request:Request){
  if(!sameOrigin(request)||request.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
}
export const GET=apiRoute(path,async(req:Request,c:Context)=>{
  const {id}=await c.params;
  return json(getReview(id,await orderActor(req,id)));
});
export const POST=apiRoute(path,async(req:Request,c:Context)=>{
  verify(req);
  const {id}=await c.params;
  const payload=choice.parse(await readBody(req));
  const actor=await orderActor(req,id);
  const review=submitReview(id,actor,payload);
  const order=presentOrder(getServiceOrder(id,actor),actor);
  return json(order.bookingEnabled?{...review,bookingEnabled:true,bookingPending:order.bookingPending}:review);
});
export const PATCH=apiRoute(path,async(req:Request,c:Context)=>{
  verify(req);
  const {id}=await c.params;
  z.object({action:z.literal('start')}).strict().parse(await readBody(req));
  return json(startReview(id,await orderActor(req,id)));
});
export const {PUT,DELETE,HEAD,OPTIONS}=apiDefaults(path,['GET','POST','PATCH']);
