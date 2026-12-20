import {apiDefaults,apiRoute,HttpError,identity,json,readBody} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {correction,correctIssue} from '../../../../../lib/criterion/review-issues';

const path='/api/service-orders/[id]/correction';
export const POST=apiRoute(path,async(req:Request,c:{params:Promise<{id:string}>})=>{
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const {id}=await c.params;
  const data=correction.parse(await readBody(req));
  return json(correctIssue(id,(await identity()).userId,data));
});
export const {GET,PUT,PATCH,DELETE,HEAD,OPTIONS}=apiDefaults(path,['POST']);
