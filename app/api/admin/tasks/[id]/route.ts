import { z } from 'zod';
import { apiDefaults, apiRoute, json } from '../../../../../lib/criterion/server';
import { requireStaff } from '../../../../../lib/criterion/admin-access';
import { taskDetail } from '../../../../../lib/criterion/admin-tasks';

const path = '/api/admin/tasks/[id]';
export const GET = apiRoute(path, async (req:Request, context:{params:Promise<{id:string}>}) => {
  const actor = await requireStaff('operator');
  const page = z.coerce.number().int().min(1).max(100000).parse(new URL(req.url).searchParams.get('page') ?? 1);
  return json(taskDetail((await context.params).id,actor.userId,page));
});
export const { HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = apiDefaults(path,['GET']);
