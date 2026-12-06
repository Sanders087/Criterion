import {z} from 'zod';
import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../../lib/criterion/server';
import {requireStaff} from '../../../../../lib/criterion/admin-access';
import {accountActions,accountReasons,changeManagedAccount,managedAccount} from '../../../../../lib/criterion/admin-accounts';
import {sameOrigin} from '../../../../../lib/criterion/request-security';

const path='/api/admin/users/[id]';
type Context = {params:Promise<{id:string}>};
const idSchema=z.string().min(1).max(128);
const input=z.object({action:z.enum(accountActions),expectedVersion:z.number().int().nonnegative(),reason:z.enum(accountReasons)}).strict();

export const GET=apiRoute(path,async (_req:Request,context:Context)=>{
  const actor=await requireStaff('admin');
  const id=idSchema.parse((await context.params).id);
  return json({account:managedAccount(actor.userId,id)});
});

export const POST=apiRoute(path,async (req:Request,context:Context)=>{
  const actor=await requireStaff('admin');
  if (!sameOrigin(req)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const id=idSchema.parse((await context.params).id);
  const {action,expectedVersion,reason}=input.parse(await readBody(req));
  return json(changeManagedAccount(actor.userId,id,action,expectedVersion,reason));
});
export const {PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET','POST']);
