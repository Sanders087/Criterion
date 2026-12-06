import { apiDefaults,apiRoute,HttpError,json,readBody } from '../../../../../../lib/criterion/server';
import { sameOrigin } from '../../../../../../lib/criterion/request-security';
import { requireStaff } from '../../../../../../lib/criterion/admin-access';
import { bankCommandInput,manageBankOrder } from '../../../../../../lib/criterion/admin-bank-commands';
import { staffOrder } from '../../../../../../lib/criterion/admin-sales';

const path='/api/admin/orders/[id]/manage';

export const POST=apiRoute(path,async(req:Request,context:{params:Promise<{id:string}>})=>{
  const staff=await requireStaff('admin');
  if(!sameOrigin(req)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const input=bankCommandInput.parse(await readBody(req));
  const {id}=await context.params;
  await manageBankOrder(id,staff.userId,input);
  const detail=staffOrder(id,true);
  return json(detail,detail.paymentManagement.pending?202:200);
});

export const {GET,HEAD,PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['POST']);
