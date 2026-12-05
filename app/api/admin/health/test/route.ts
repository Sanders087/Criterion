import { z } from 'zod';
import { requireStaff, recordAdminAction } from '../../../../../lib/criterion/admin-access';
import { systemNames, type SystemTest } from '../../../../../lib/criterion/admin-health-types';
import { checkLimit } from '../../../../../lib/criterion/rate-limit';
import { sameOrigin } from '../../../../../lib/criterion/request-security';
import { apiDefaults, apiRoute, HttpError, json, readBody } from '../../../../../lib/criterion/server';
import { runSystemTest } from '../../../../../lib/server/admin-health';

const path = '/api/admin/health/test';
const input = z.object({target:z.enum(Object.keys(systemNames) as SystemTest[])}).strict();

export const POST = apiRoute(path, async (request: Request) => {
  const actor = await requireStaff('admin');
  if (!sameOrigin(request)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const {target} = input.parse(await readBody(request));
  await checkLimit('admin-health:'+actor.userId,'admin_quality',8,60_000,Date.now(),true);
  recordAdminAction(actor.userId,'health.test',target);
  return json(await runSystemTest(target,actor.userId));
});
export const {GET,HEAD,PUT,PATCH,DELETE,OPTIONS} = apiDefaults(path,['POST']);
