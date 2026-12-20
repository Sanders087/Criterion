import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../lib/criterion/server';
import {sameOrigin} from '../../../../lib/criterion/request-security';
import {requireStaff} from '../../../../lib/criterion/admin-access';
import {changeSchedule,visibleSchedule} from '../../../../lib/criterion/schedule-store';

const path='/api/admin/schedule';
const publish=z.object({start:z.number().int().positive(),requestId:z.string().uuid()}).strict();
const remove=z.object({id:z.string().uuid()}).strict();

export const GET=apiRoute(path,async()=>{
  const actor=await requireStaff('operator');
  return json(await visibleSchedule(actor.userId));
});
async function update(req:Request){
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const actor=await requireStaff('operator');
  const body=await readBody(req);
  changeSchedule(actor.userId,req.method==='POST'?publish.parse(body):remove.parse(body));
  return json(await visibleSchedule(actor.userId));
}
export const POST=apiRoute(path,update);
export const DELETE=apiRoute(path,update);
export const {PUT,PATCH,HEAD,OPTIONS}=apiDefaults(path,['GET','POST','DELETE']);
