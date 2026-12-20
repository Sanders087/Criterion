import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../lib/criterion/server';
import {requireStaff} from '../../../../lib/criterion/admin-access';
import {retentionInput,retentionSettings} from '../../../../lib/criterion/admin-retention';
import {sameOrigin} from '../../../../lib/criterion/request-security';

const path='/api/admin/retention';
export const GET=apiRoute(path,async()=>{
  const actor=await requireStaff('admin');
  return json(retentionSettings(actor.userId));
});
export const POST=apiRoute(path,async req=>{
  if(!sameOrigin(req))throw new HttpError(403,'Недопустимый источник запроса.');
  const actor=await requireStaff('admin');
  return json(retentionSettings(actor.userId,retentionInput.parse(await readBody(req))));
});
export const {HEAD,PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET','POST']);
