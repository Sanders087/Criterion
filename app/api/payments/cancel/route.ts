import {z} from 'zod';
import {documentOwner} from '../../../../lib/criterion/guest';
import {cancelPayment} from '../../../../lib/criterion/payments';
import {sameOrigin} from '../../../../lib/criterion/request-security';
import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../lib/criterion/server';

const path='/api/payments/cancel';
const input=z.object({documentId:z.string().uuid(),orderId:z.string().uuid()}).strict();

export const POST=apiRoute(path,async(request:Request)=>{
  if(!sameOrigin(request))throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const {documentId,orderId}=input.parse(await readBody(request));
  return json(await cancelPayment(documentId,await documentOwner(request,documentId),orderId));
});
export const {GET,HEAD,PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['POST']);
