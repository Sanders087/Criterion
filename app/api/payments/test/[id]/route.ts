import { apiDefaults } from '../../../../../lib/criterion/server';
import { testOrderAction } from '../../../../../lib/criterion/test-order-actions';

const route = '/api/payments/test/[id]';
export const POST = testOrderAction(route,'owner');
export const {GET,HEAD,PUT,PATCH,DELETE,OPTIONS} = apiDefaults(route,['POST']);
