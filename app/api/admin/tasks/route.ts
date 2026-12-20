import { z } from 'zod';
import { apiDefaults, apiRoute, json, HttpError, readBody } from '../../../../lib/criterion/server';
import { requireStaff } from '../../../../lib/criterion/admin-access';
import { sameOrigin } from '../../../../lib/criterion/request-security';
import { taskQueue, taskSteps } from '../../../../lib/criterion/admin-tasks';

const path = '/api/admin/tasks';
const filters = z.object({
  stage: z.enum(['active','all','soon','overdue','awaiting_client',...taskSteps]).default('active'),
  packageId: z.enum(['all','video','consultation']).default('all'),
  sort: z.enum(['priority','activity']).default('priority'),
  page: z.coerce.number().int().min(1).max(100000).default(1),
});
export const GET = apiRoute(path, async (req:Request) => {
  const actor=await requireStaff('operator');
  const { stage, page, packageId, sort } = filters.strict().parse(Object.fromEntries(new URL(req.url).searchParams));
  return json(taskQueue(stage,'',page,packageId,sort,actor.userId));
});
// Keep customer emails out of browser history and infrastructure access logs.
export const POST = apiRoute(path, async (req:Request) => {
  const actor=await requireStaff('operator');
  if (!sameOrigin(req)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const { stage, q, page, packageId, sort } = filters.extend({q:z.string().trim().min(1).max(254)}).strict().parse(await readBody(req));
  return json(taskQueue(stage,q,page,packageId,sort,actor.userId));
});
export const { HEAD, PUT, PATCH, DELETE, OPTIONS } = apiDefaults(path,['GET','POST']);
