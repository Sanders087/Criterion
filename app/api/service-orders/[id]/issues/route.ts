import {apiDefaults,apiRoute,json} from '../../../../../lib/criterion/server';
import {orderActor} from '../../../../../lib/criterion/order-review';
import {issueList} from '../../../../../lib/criterion/review-issues';

const path='/api/service-orders/[id]/issues';
export const GET=apiRoute(path,async(req:Request,c:{params:Promise<{id:string}>})=>{
  const {id}=await c.params;
  return json(issueList(id,await orderActor(req,id)));
});
export const {POST,PUT,PATCH,DELETE,HEAD,OPTIONS}=apiDefaults(path,['GET']);
