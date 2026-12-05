import { apiDefaults } from '../../../../../lib/criterion/server';
import { testOrderAction } from '../../../../../lib/criterion/test-order-actions';

const route = '/api/admin/test-orders/[id]';
export const POST = testOrderAction(route,'admin');
export const {GET,HEAD,PUT,PATCH,DELETE,OPTIONS} = apiDefaults(route,['POST']);
