import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../../lib/criterion/request-security';
import {requireStaff} from '../../../../../../lib/criterion/admin-access';
import {changeDelivery,deliveryInput,deliverySummary} from '../../../../../../lib/criterion/delivery-support';

const path='/api/admin/orders/[id]/delivery';
type Context={params:Promise<{id:string}>};
export const GET=apiRoute(path,async(_req:Request,context:Context)=>{
  await requireStaff('support');
  return json(deliverySummary((await context.params).id));
});
export const POST=apiRoute(path,async(req:Request,context:Context)=>{
  if(!sameOrigin(req))throw new HttpError(403,'Недопустимый источник запроса.');
  const input=deliveryInput.parse(await readBody(req));
  const actor=await requireStaff('admin');
  return json(changeDelivery((await context.params).id,actor.userId,input));
});
export const {HEAD,PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET','POST']);
