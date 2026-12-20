import { identity, apiDefaults, apiRoute, HttpError } from '../../../../../lib/criterion/server';
import { isOrderOperator, operatorDocument } from '../../../../../lib/criterion/service-orders';
import { docx } from '../../../../../lib/criterion/export';

const path = '/api/service-orders/[id]/document';
export const GET = apiRoute(path, async (_req: Request, context: {params: Promise<{id:string}>}) => {
  const user = await identity();
  if (!isOrderOperator(user.userId)) throw new HttpError(403, 'Недостаточно прав.');
  const doc = operatorDocument((await context.params).id,user.userId);
  return new Response(docx(doc) as BodyInit, { headers: {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Content-Disposition': 'attachment; filename="Criterion.docx"', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  } });
});
export const { POST, PUT, PATCH, DELETE, OPTIONS } = apiDefaults(path, ['GET']);
