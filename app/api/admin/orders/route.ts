import {apiDefaults,apiRoute,json} from '../../../../lib/criterion/server';
import {requireStaff} from '../../../../lib/criterion/admin-access';
import {staffOrders,staffListParams} from '../../../../lib/criterion/admin-sales';

const path = '/api/admin/orders';
const list = apiRoute(path,async(request:Request)=>{
  await requireStaff('support');
  return json(staffOrders(await staffListParams(request)));
});
export const GET=list, POST=list;
export const {PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET','POST']);
