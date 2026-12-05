import { z } from 'zod';
import { requireStaff } from './admin-access';
import { sameOrigin } from './request-security';
import { apiRoute, HttpError, identity, json, readBody } from './server';
import { changeTestOrder } from './test-orders';

const input = z.object({action:z.enum(['confirm','cancel'])}).strict();

export function testOrderAction(route:string, scope:'admin'|'owner') {
  return apiRoute(route, async (req:Request, context:{params:Promise<{id:string}>}) => {
    const account = scope === 'admin' ? await requireStaff('admin') : await identity();
    if (!sameOrigin(req)) throw new HttpError(403, 'Запрос должен исходить из этого приложения.');
    const {id} = await context.params;
    const {action} = input.parse(await readBody(req));
    return json(changeTestOrder(account.userId,z.string().uuid().parse(id),action,scope === 'owner'));
  });
}
