import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {getServiceOrder,presentOrder} from '../../../../../lib/criterion/service-orders';
import {getReview,orderActor,requestChanges,submitReview,startReview} from '../../../../../lib/criterion/order-review';

const path='/api/service-orders/[id]/review';
type Context={params:Promise<{id:string}>};
const handoff=z.number().int().positive();
const choice=z.object({number:z.number().int().positive(),revision:z.number().int().nonnegative(),
  requestId:z.string().uuid(),expectedHandoff:handoff.optional(),respondToChanges:z.literal(true).optional()}).strict();
const update=z.discriminatedUnion('action',[
  z.object({action:z.literal('start'),expectedHandoff:handoff.optional()}).strict(),
  z.object({action:z.literal('request_changes'),expectedHandoff:handoff,revision:z.number().int().nonnegative(),
    requestId:z.string().uuid(),reason:z.string().trim().min(5).max(1000)
      .refine(text=>text.isWellFormed()&&!/[\x00-\x08\x0B\x0C\x0E-\x1F]/u.test(text))}).strict(),
]);
function verify(request:Request){
  if(!sameOrigin(request)||request.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
}
export const GET=apiRoute(path,async(req:Request,c:Context)=>{
  const {id}=await c.params;
  const cursors=new URL(req.url).searchParams.getAll('beforeHandoff');
  if(cursors.length>1||cursors.length===1&&(!/^[1-9]\d{0,15}$/.test(cursors[0])||!Number.isSafeInteger(Number(cursors[0]))))
    throw new HttpError(400,'Некорректный номер передачи договора.');
  return json(getReview(id,await orderActor(req,id),true,cursors.length?Number(cursors[0]):undefined));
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
  const payload=update.parse(await readBody(req));
  const actor=await orderActor(req,id);
  return json(payload.action==='start'?startReview(id,actor,payload.expectedHandoff):requestChanges(id,actor,payload));
});
export const {PUT,DELETE,HEAD,OPTIONS}=apiDefaults(path,['GET','POST','PATCH']);
