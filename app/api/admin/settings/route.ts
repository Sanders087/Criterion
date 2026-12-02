import { z } from 'zod';
import { apiDefaults,apiRoute,HttpError,json,readBody } from '../../../../lib/criterion/server';
import { requireStaff } from '../../../../lib/criterion/admin-access';
import { salesConfiguration,publishSales } from '../../../../lib/criterion/admin-settings';
import { sameOrigin } from '../../../../lib/criterion/request-security';

const path='/api/admin/settings';
const terms=z.string().trim().max(3000);
const edit=z.object({version:z.number().int().nonnegative(),videoEnabled:z.boolean(),consultationEnabled:z.boolean(),
  signatureTerms:terms,videoTerms:terms,consultationTerms:terms}).strict();
export const GET=apiRoute(path,async()=>{
  await requireStaff('admin');
  return json(salesConfiguration());
});
export const PUT=apiRoute(path,async req=>{
  const account=await requireStaff('admin');
  if (!sameOrigin(req)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  return json(publishSales(account.userId,edit.parse(await readBody(req))));
});
export const {HEAD,POST,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET','PUT']);
