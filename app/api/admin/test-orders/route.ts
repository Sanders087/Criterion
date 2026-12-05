import { z } from 'zod';
import { apiDefaults, apiRoute, HttpError, json, readBody } from '../../../../lib/criterion/server';
import { sameOrigin } from '../../../../lib/criterion/request-security';
import { requireStaff } from '../../../../lib/criterion/admin-access';
import { PACKAGE_IDS } from '../../../../lib/criterion/packages';
import { createTestOrder } from '../../../../lib/criterion/test-orders';

const route = '/api/admin/test-orders';
const input = z.object({
  requestId:z.string().uuid(), packageId:z.enum(PACKAGE_IDS), ownerId:z.string().trim().min(1).max(200).optional(),
}).strict();

export const POST = apiRoute(route, async (req:Request) => {
  const admin = await requireStaff('admin');
  if (!sameOrigin(req)) throw new HttpError(403, 'Запрос должен исходить из этого приложения.');
  const data = input.parse(await readBody(req));
  return json(createTestOrder(admin.userId,data.requestId,data.packageId,data.ownerId),201);
});
export const {GET,HEAD,PUT,PATCH,DELETE,OPTIONS} = apiDefaults(route,['POST']);
