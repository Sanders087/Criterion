import {apiDefaults,apiRoute,HttpError,json} from '../../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../../lib/criterion/request-security';
import {adminRoles,requireStaff} from '../../../../../../lib/criterion/admin-access';
import {staffOrder,staffPaymentCheck} from '../../../../../../lib/criterion/admin-sales';

const path='/api/admin/orders/[id]/reconcile';
export const POST=apiRoute(path,async(req:Request,context:{params:Promise<{id:string}>})=>{
  const staff=await requireStaff('support');
  if (!sameOrigin(req)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const {id}=await context.params;
  await staffPaymentCheck(id,staff.userId);
  return json(staffOrder(id,adminRoles(staff.userId).admin));
});
export const {GET,HEAD,PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['POST']);
