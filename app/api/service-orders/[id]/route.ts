import { z } from 'zod';
import { identity, json, apiDefaults, apiRoute, readBody, HttpError } from '../../../../lib/criterion/server';
import { sameOrigin } from '../../../../lib/criterion/request-security';
import { getServiceOrder, isOrderOperator, presentOrder, updateServiceOrder } from '../../../../lib/criterion/service-orders';
import { isVideoLink } from '../../../../lib/criterion/video-limits';

const https = z.string().max(2000).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}, 'Нужна HTTPS-ссылка');
const videoUrl = z.string().refine(isVideoLink, 'Укажите полную HTTPS-ссылку на видео без логина и пароля.');
const version = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('video'), version, url: videoUrl }).strict(),
  z.object({ action: z.literal('offer'), version, at: z.string().datetime({offset:true}), timezone: z.string().min(1).max(100), url: https }).strict(),
  z.object({ action: z.literal('accept'), version }).strict(),
  z.object({ action: z.literal('complete'), version }).strict(),
]);
type Context = { params: Promise<{id:string}> };
const path = '/api/service-orders/[id]';

export const GET = apiRoute(path, async (_req: Request, context: Context) => {
  const user = await identity();
  return json(presentOrder(getServiceOrder((await context.params).id, user.userId, isOrderOperator(user.userId)),user.userId));
});
export const PATCH = apiRoute(path, async (req: Request, context: Context) => {
  const user = await identity();
  if (!sameOrigin(req)) throw new HttpError(403, 'Запрос должен исходить из этого приложения.');
  const data = schema.parse(await readBody(req)), operator = isOrderOperator(user.userId);
  const row = getServiceOrder((await context.params).id, user.userId, operator), order = presentOrder(row,user.userId);
  if (data.action === 'accept' ? row.owner !== user.userId : !operator) throw new HttpError(403, 'Недостаточно прав для этого действия.');
  if (!order.paid) throw new HttpError(409, 'Заказ не оплачен или оплата возвращена.');
  if (!(data.action==='video'?order.access?.video:order.access?.consultation))
    throw new HttpError(409,'Эта услуга недоступна для заказа.');
  if (data.version !== order.version) throw new HttpError(409, 'Заказ изменился. Обновите страницу.');
  if (data.action === 'video') {
    // Older clients may still have the URL form open. Never record fulfillment.
    throw new HttpError(409,'Загрузите видео файлом или запишите его в чате.');
  } else {
    if (!order.snapshot.consultationMinutes) throw new HttpError(409, 'Консультация не входит в пакет.');
    if (data.action === 'offer') {
      try { new Intl.DateTimeFormat('ru-RU', { timeZone: data.timezone }); }
      catch { throw new HttpError(400, 'Укажите часовой пояс IANA, например Europe/Moscow.'); }
      if (Date.parse(data.at) <= Date.now() || row.consultation_status === 'completed')
        throw new HttpError(409, 'Укажите будущее время для незавершённой консультации.');
    } else if (data.action === 'accept') {
      if (row.consultation_status !== 'offered' || Date.parse(row.consultation_at || '') <= Date.now())
        throw new HttpError(409, 'Время уже изменилось или прошло. Нужен новый вариант встречи.');
    } else if (row.consultation_status !== 'scheduled' || Date.parse(row.consultation_at || '') + order.snapshot.consultationMinutes * 60000 > Date.now()) {
      throw new HttpError(409, 'Консультацию можно завершить после согласованного часа встречи.');
    }
  }
  updateServiceOrder(row.id, data.version, user.userId, data);
  return json(presentOrder(getServiceOrder(row.id, user.userId, operator),user.userId));
});
export const { POST, PUT, DELETE, OPTIONS } = apiDefaults(path, ['GET','PATCH']);
