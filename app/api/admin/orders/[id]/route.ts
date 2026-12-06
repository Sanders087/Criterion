import {apiDefaults,apiRoute,json} from '../../../../../lib/criterion/server';
import {adminRoles,requireStaff} from '../../../../../lib/criterion/admin-access';
import {staffOrder} from '../../../../../lib/criterion/admin-sales';

const path='/api/admin/orders/[id]';
export const GET=apiRoute(path,async(_req:Request,context:{params:Promise<{id:string}>})=>{
  const staff=await requireStaff('support');
  return json(staffOrder((await context.params).id,adminRoles(staff.userId).admin));
});
export const {POST,PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET']);
