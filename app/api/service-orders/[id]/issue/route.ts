import {apiDefaults,apiRoute,HttpError,identity,json,readBody} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {confirmIssue} from '../../../../../lib/criterion/review-publish';
import {confirmation} from '../../../../../lib/criterion/review-approval';

const path='/api/service-orders/[id]/issue';
export const POST=apiRoute(path,async(req:Request,c:{params:Promise<{id:string}>})=>{
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const {id}=await c.params;
  const data=confirmation.parse(await readBody(req));
  return json(await confirmIssue(id,(await identity()).userId,data,async()=>(await identity()).userId));
});
export const {GET,PUT,PATCH,DELETE,HEAD,OPTIONS}=apiDefaults(path,['POST']);
