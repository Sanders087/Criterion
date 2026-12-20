import {z} from 'zod';
import {metrikaClientId} from '../../../../lib/metrika-purchases.mjs';
import {recordServerGoal} from '../../../../lib/server/metrika-goals';
import {digest, sessionCookie, sessionToken} from '../../../../lib/criterion/auth';
import {consumeLoginLink, requestLoginLink} from '../../../../lib/criterion/login-link';
import {checkLimit} from '../../../../lib/criterion/rate-limit';
import {clientAddress, sameOrigin} from '../../../../lib/criterion/request-security';
import {apiDefaults, apiRoute, HttpError, json, parseBodyJson} from '../../../../lib/criterion/server';

const path = '/api/auth/link';
const input = z.discriminatedUnion('action', [
  z.object({action:z.literal('request'),email:z.string().trim().email().max(254)}).strict(),
  z.object({action:z.literal('consume'),token:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
]);
const notice = 'Если для этого адреса доступен вход по ссылке, письмо скоро придёт. Проверьте входящие и спам.';

export const POST = apiRoute(path, async (request: Request) => {
  if (!sameOrigin(request) || request.headers.get('sec-fetch-site') === 'cross-site') {
    throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  }
  if (!request.headers.get('content-type')?.includes('application/json')) throw new HttpError(415,'Ожидается JSON.');
  if (Number(request.headers.get('content-length')) > 4096) throw new HttpError(413,'Слишком большой запрос.');
  const raw = await request.text();
  if (raw.length > 4096) throw new HttpError(413,'Слишком большой запрос.');
  const data = input.parse(parseBodyJson(raw));
  const now = Date.now(), ip = clientAddress(request), known = ip !== 'unknown';
  if (data.action === 'request') {
    const email = data.email.toLowerCase();
    await checkLimit('login-link:send:ip:' + ip,'mail_address',20,3600000,now,known);
    await checkLimit('login-link:send:to:' + email,'mail_recipient',3,3600000,now,known);
    await requestLoginLink(email);
    return json({ok:true,message:notice});
  }

  await checkLimit('login-link:use:ip:' + ip,'mail_address',40,900000,now,known);
  const tokenHash = await digest(data.token);
  await checkLimit('login-link:use:' + tokenHash,'mail_token',5,900000,now,known);
  const login = await consumeLoginLink(tokenHash,sessionToken(request.headers));
  if (login.registered) void recordServerGoal('registration_complete',metrikaClientId(request.headers.get('cookie')));
  const response = json({ok:true});
  response.headers.set('Set-Cookie',sessionCookie(login.token,login.sessionSeconds));
  return response;
});

export const {GET, HEAD, PUT, PATCH, DELETE, OPTIONS} = apiDefaults(path,['POST']);
