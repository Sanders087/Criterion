import { z } from 'zod';
import { apiDefaults,apiRoute,HttpError,json,readBody } from '../../../../lib/criterion/server';
import { changeStaffRole,listStaff,requireStaff } from '../../../../lib/criterion/admin-access';
import { sameOrigin } from '../../../../lib/criterion/request-security';

const path='/api/admin/roles';
const edit=z.object({accountId:z.string().min(1).max(128),role:z.enum(['support','operator']),enabled:z.boolean()}).strict();
export const GET=apiRoute(path,async req=>{
  await requireStaff('admin');
  const search=new URL(req.url).searchParams;
  const page=z.coerce.number().int().min(0).max(100000).parse(search.get('page')||0);
  return json(listStaff(page,''));
});
export const POST=apiRoute(path,async req=>{
  await requireStaff('admin');
  if (!sameOrigin(req)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const input=z.object({account:z.string().trim().min(1).max(254)}).strict().parse(await readBody(req));
  return json(listStaff(0,input.account));
});
export const PUT=apiRoute(path,async req=>{
  const account=await requireStaff('admin');
  if (!sameOrigin(req)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const data=edit.parse(await readBody(req));
  changeStaffRole(account.userId,data.accountId,data.role,data.enabled);
  return json({ok:true});
});
export const {HEAD,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET','POST','PUT']);
