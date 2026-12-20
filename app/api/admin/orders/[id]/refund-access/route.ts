import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../../lib/criterion/request-security';
import {requireStaff} from '../../../../../../lib/criterion/admin-access';
import {assignRefund,decisionInput,refundSummary} from '../../../../../../lib/criterion/admin-refund-access';

const path='/api/admin/orders/[id]/refund-access';
type Context={params:Promise<{id:string}>};
export const GET=apiRoute(path,async(_req:Request,context:Context)=>{
  await requireStaff('admin');
  return json(refundSummary((await context.params).id));
});
export const POST=apiRoute(path,async(req:Request,context:Context)=>{
  if(!sameOrigin(req))throw new HttpError(403,'Недопустимый источник запроса.');
  const actor=await requireStaff('admin');
  const data=decisionInput.parse(await readBody(req));
  return json(assignRefund((await context.params).id,actor.userId,data));
});
export const {HEAD,PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET','POST']);
