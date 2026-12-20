import { z } from 'zod';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {queueHandoff} from '../../../../../lib/criterion/handoff-mail';
import {kickDeadlineMail} from '../../../../../lib/criterion/deadline-mail';
import { apiDefaults, apiRoute, json, HttpError, readBody } from '../../../../../lib/criterion/server';
import { requireStaff } from '../../../../../lib/criterion/admin-access';
import { taskDetail } from '../../../../../lib/criterion/admin-tasks';

const path = '/api/admin/tasks/[id]';
export const GET = apiRoute(path, async (req:Request, context:{params:Promise<{id:string}>}) => {
  const actor = await requireStaff('operator');
  const page = z.coerce.number().int().min(1).max(100000).parse(new URL(req.url).searchParams.get('page') ?? 1);
  return json(taskDetail((await context.params).id,actor.userId,page));
});
const reminder=z.object({action:z.literal('remind'),requestId:z.string().uuid()}).strict();

export const POST=apiRoute(path,async(req:Request,context:{params:Promise<{id:string}>})=>{
  const actor=await requireStaff('operator');
  if(!sameOrigin(req)||req.headers.get('sec-fetch-site')==='cross-site')
    throw new HttpError(403,'Недопустимый источник запроса.');
  const {requestId}=reminder.parse(await readBody(req));
  queueHandoff((await context.params).id,actor.userId,requestId);
  kickDeadlineMail();
  return json({queued:true});
});
export const { HEAD, PUT, PATCH, DELETE, OPTIONS } = apiDefaults(path,['GET','POST']);
