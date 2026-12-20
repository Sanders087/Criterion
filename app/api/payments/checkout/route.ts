import {getAccount} from '../../../../lib/criterion/auth';
import {mailReady} from '../../../../lib/criterion/mail';
import {mailConfig} from '../../../../lib/criterion/email-tokens';
import {documentOwner} from '../../../../lib/criterion/guest';
import {PACKAGE_IDS} from '../../../../lib/criterion/packages';
import {sameOrigin} from '../../../../lib/criterion/request-security';
import {z} from 'zod';
import {json,apiDefaults, apiRoute,readBody,HttpError} from '../../../../lib/criterion/server';
import {checkout} from '../../../../lib/criterion/payments';
import {metrikaClientId} from '../../../../lib/metrika-purchases.mjs';
export const POST = apiRoute('/api/payments/checkout', async (request:Request) => {
  if(!sameOrigin(request))throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const {documentId,receiptEmail,packageId,offerKey,existingOrderId,revision}=z.object({revision:z.number().int().nonnegative().optional(),documentId:z.string().uuid(),packageId:z.enum(PACKAGE_IDS),offerKey:z.string().regex(/^[0-9a-f]{64}$/).optional(),existingOrderId:z.string().uuid().optional(),receiptEmail:z.string().trim().email().max(64).optional()}).strict().parse(await readBody(request));
  const owner=await documentOwner(request,documentId);
  const guest=owner.startsWith('guest:');
  if(guest&&!mailReady(mailConfig()))throw new HttpError(503,'Почта временно недоступна. Попробуйте оплатить позже.');
  const email=receiptEmail||(!guest?(await getAccount())?.email:undefined);
  if(!email)throw new HttpError(400,'Укажите адрес электронной почты.');
  return json(await checkout(documentId,owner,email,packageId,offerKey,existingOrderId,metrikaClientId(request.headers.get('cookie')),revision));
});

export const { GET, HEAD, PUT, PATCH, DELETE, OPTIONS } = apiDefaults('/api/payments/checkout', ['POST']);
