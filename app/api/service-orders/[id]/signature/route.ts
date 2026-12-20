import { identity, apiDefaults, apiRoute, json, HttpError } from '../../../../../lib/criterion/server';
import { sameOrigin } from '../../../../../lib/criterion/request-security';
import { getServiceOrder, isOrderOperator, presentOrder, signedDocument, updateServiceOrder } from '../../../../../lib/criterion/service-orders';

type Context = { params: Promise<{ id: string }> };
const path = '/api/service-orders/[id]/signature';
const maxBytes = 5 * 1024 * 1024;

export const GET = apiRoute(path, async (_req: Request, context: Context) => {
  const user = await identity();
  const bytes = signedDocument((await context.params).id, user.userId, isOrderOperator(user.userId));
  return new Response(bytes as BodyInit, { headers: {
    'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="Criterion-signed.pdf"',
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  } });
});

export const PUT = apiRoute(path, async (req: Request, context: Context) => {
  const user = await identity();
  if (!isOrderOperator(user.userId) || !sameOrigin(req)) throw new HttpError(403, 'Недостаточно прав.');
  const { id } = await context.params;
  const order = presentOrder(getServiceOrder(id, user.userId, true),user.userId);
  if (order.review) throw new HttpError(409,'Подтвердите выдачу через редактор договора.');
  if (!order.access?.review || !order.snapshot.signature) throw new HttpError(409, 'Подпись недоступна для этого заказа.');
  const header = req.headers.get('x-order-version') || '';
  const version = Number(header);
  if (!/^\d+$/.test(header) || !Number.isSafeInteger(version)) throw new HttpError(400, 'Укажите версию заказа.');
  if (order.version !== version) throw new HttpError(409, 'Заказ изменился. Обновите страницу.');
  if (req.headers.get('content-type') !== 'application/pdf' || !req.body) throw new HttpError(400, 'Загрузите подписанный PDF.');
  if (Number(req.headers.get('content-length')) > maxBytes) throw new HttpError(413, 'PDF должен быть не больше 5 МБ.');
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { await reader.cancel(); throw new HttpError(413, 'PDF должен быть не больше 5 МБ.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = Buffer.concat(chunks, size);
  if (!/^%PDF-\d\.\d/.test(bytes.subarray(0, 8).toString('latin1'))) throw new HttpError(400, 'Файл не является PDF.');
  updateServiceOrder(id, version, user.userId, { action: 'signature', bytes });
  return json(presentOrder(getServiceOrder(id, user.userId, true),user.userId));
});
export const { POST, PATCH, DELETE, OPTIONS } = apiDefaults(path, ['GET','PUT']);
