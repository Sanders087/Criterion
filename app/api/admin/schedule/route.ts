import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../lib/criterion/server';
import {sameOrigin} from '../../../../lib/criterion/request-security';
import {requireStaff} from '../../../../lib/criterion/admin-access';
import {changeSchedule,planSchedule,readSchedule,visibleSchedule} from '../../../../lib/criterion/schedule-store';

const path='/api/admin/schedule';
const publish=z.object({start:z.number().int().positive(),requestId:z.string().uuid()}).strict();
const remove=z.object({id:z.string().uuid()}).strict();
const starts=z.array(z.number().int().positive().multipleOf(60000)).min(1).max(240);
const range=z.object({day:z.number().int().min(1).max(7),from:z.string().length(5),to:z.string().length(5)}).strict();
const planning=z.discriminatedUnion('action',[
  z.object({action:z.literal('preview'),starts}).strict(),
  z.object({action:z.literal('publish'),starts,requestId:z.string().uuid()}).strict(),
  z.object({action:z.enum(['previewWeekly','weekly']),version:z.number().int().nonnegative(),
    weekly:z.array(range).max(28),closedDates:z.array(z.string().length(10)).max(366)}).strict(),
]);
const post=z.union([publish,planning]);

export const GET=apiRoute(path,async()=>{
  const actor=await requireStaff('operator');
  return json(await readSchedule(actor.userId));
});
async function update(req:Request){
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Недопустимый источник запроса.');
  const actor=await requireStaff('operator');
  const body=await readBody(req);
  const command=req.method==='POST'?post.parse(body):remove.parse(body);
  if('action' in command)return json(await planSchedule(actor.userId,command));
  changeSchedule(actor.userId,command);
  return json(await visibleSchedule(actor.userId));
}
export const POST=apiRoute(path,update);
export const DELETE=apiRoute(path,update);
export const {PUT,PATCH,HEAD,OPTIONS}=apiDefaults(path,['GET','POST','DELETE']);
