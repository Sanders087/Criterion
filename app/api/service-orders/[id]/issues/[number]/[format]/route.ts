import {apiDefaults,apiRoute} from '../../../../../../../lib/criterion/server';
import {orderActor} from '../../../../../../../lib/criterion/order-review';
import {downloadIssue} from '../../../../../../../lib/criterion/review-issues';

const path='/api/service-orders/[id]/issues/[number]/[format]';
export const GET=apiRoute(path,async(req:Request,c:{params:Promise<{id:string;number:string;format:string}>})=>{
  const {id,number,format}=await c.params;
  return downloadIssue(id,await orderActor(req,id),number,format);
});
export const {POST,PUT,PATCH,DELETE,HEAD,OPTIONS}=apiDefaults(path,['GET']);
