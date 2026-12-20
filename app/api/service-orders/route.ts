import { identity, json, apiDefaults, apiRoute, HttpError } from '../../../lib/criterion/server';
import { isOrderOperator, listOperatorOrders } from '../../../lib/criterion/service-orders';

const path = '/api/service-orders';
export const GET = apiRoute(path, async () => {
  const user = await identity();
  if (!isOrderOperator(user.userId)) throw new HttpError(403, 'Этот раздел доступен ответственному за заказы.');
  return json({ orders: listOperatorOrders(user.userId) });
});
export const { POST, PUT, PATCH, DELETE, OPTIONS } = apiDefaults(path, ['GET']);
