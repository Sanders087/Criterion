import {guestSession,guestLimit,expireGuests,documentOwner} from '../../../lib/criterion/guest';
import {getDb} from '../../../db';
import {documents} from '../../../db/schema';
import {and,eq,isNull,sql} from 'drizzle-orm';
import {getAccount} from '../../../lib/criterion/auth';
import { AppError } from '../../../lib/criterion/app-error';
import { z } from 'zod';
import { getDatabase } from '../../../db/sqlite.mjs';
import { insertDocumentForActiveOwner } from '../../../db/owner-writes.mjs';
import { publishedVersion } from '../../../lib/criterion/published-templates';
import { makeContract } from '../../../lib/criterion/domain';
import { presentContract } from '../../../lib/criterion/billing';
import { identity,HttpError,json,apiDefaults, apiRoute,readBody,runtime } from '../../../lib/criterion/server';
export const POST = apiRoute('/api/documents', async (req:Request) => {
 const user=await getAccount();
 if(req.headers.get('x-criterion-claim')==='1'){
   const account=await identity();
   const {id}=z.object({id:z.string().uuid()}).parse(await readBody(req));
   const owner=await documentOwner(req,id);
   if(owner===account.userId){
     const [existing]=await getDb().select().from(documents).where(and(eq(documents.id,id),eq(documents.owner,owner)));
     if(existing)return json(presentContract(existing));
     throw new HttpError(404,'Черновик не найден.');
   }
   const [claimed]=await getDb().update(documents).set({owner:account.userId}).where(and(eq(documents.id,id),eq(documents.owner,owner),eq(documents.billingState,'unpaid'),isNull(documents.lockToken),sql`EXISTS (SELECT 1 FROM accounts WHERE id=${account.userId} AND status='active')`)).returning();
   if(!claimed)throw new HttpError(409,'Не удалось сохранить черновик. Повторите попытку.');
   return json(presentContract(claimed));
 }
 if(!user&&req.headers.get('x-criterion-guest')!=='1')await identity();
 const guest=user?null:await guestSession(req,true);
 if(guest){await guestLimit(req,'create');await expireGuests()}
 const data=z.object({kind:z.enum(['services','sale','lease','work','nda','other']),mode:z.enum(['form','ai']),title:z.string().max(160).optional()}).parse(await readBody(req));
 if(data.mode==='ai'&&!runtime().OPENAI_API_KEY)throw new AppError({status:503,code:'AI_CONFIG_INVALID',stage:'ai_processing',service:'ai',publicMessage:'ИИ пока не подключён. Выберите анкету.'});
 const doc=makeContract(data.kind,data.mode,data.title);doc.templateVersion=publishedVersion(doc.kind);const row={id:doc.id,owner:user?.userId??guest!.owner,title:doc.title,kind:doc.kind,stage:doc.stage,body:JSON.stringify(doc),revision:0,createdAt:doc.createdAt,updatedAt:doc.updatedAt,billingState:'unpaid',aiOperationsUsed:0};
 if(guest){
   await getDb().insert(documents).values(row);
   const response=json({...presentContract(row),guest:true},201);
   response.headers.append('Set-Cookie',guest.cookie);
   return response;
 }
 if (!insertDocumentForActiveOwner(getDatabase(),row)) throw new HttpError(401,'Войдите в аккаунт, чтобы создать договор.');
 return json(presentContract(row),201);
});

export const { GET, HEAD, PUT, PATCH, DELETE, OPTIONS } = apiDefaults('/api/documents', ['POST']);
