import {apiDefaults,apiRoute,json} from '../../../../../lib/criterion/server';
import {requireStaff} from '../../../../../lib/criterion/admin-access';
import {staffOrder} from '../../../../../lib/criterion/admin-sales';

const path='/api/admin/orders/[id]';
export const GET=apiRoute(path,async(_req:Request,context:{params:Promise<{id:string}>})=>{
  await requireStaff('support');
  return json(staffOrder((await context.params).id));
});
export const {POST,PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET']);
