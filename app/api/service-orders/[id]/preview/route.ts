import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,identity,json,readBody} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {previewIssue} from '../../../../../lib/criterion/review-approval';

const path='/api/service-orders/[id]/preview';
export const POST=apiRoute(path,async(req:Request,c:{params:Promise<{id:string}>})=>{
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const {id}=await c.params;
  const data=z.object({revision:z.number().int().nonnegative()}).strict().parse(await readBody(req));
  return json(await previewIssue(id,(await identity()).userId,data.revision));
});
export const {GET,PUT,PATCH,DELETE,HEAD,OPTIONS}=apiDefaults(path,['POST']);
