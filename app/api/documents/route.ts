import {presentPaymentDocument} from '../../../lib/criterion/payments';
import { recordServerGoal } from '../../../lib/server/metrika-goals';
import { metrikaClientId } from '../../../lib/metrika-purchases.mjs';
import { requireAiContent } from '../../../lib/criterion/ai-policy';
import {guestSession,guestLimit,expireGuests,documentOwner} from '../../../lib/criterion/guest';
import {getDb} from '../../../db';
import {documents} from '../../../db/schema';
import {and,eq,isNull,lt,or,sql} from 'drizzle-orm';
import {getAccount} from '../../../lib/criterion/auth';
import { z } from 'zod';
import { getDatabase } from '../../../db/sqlite.mjs';
import { insertDocumentForActiveOwner } from '../../../db/owner-writes.mjs';
import { publishedVersion } from '../../../lib/criterion/published-templates';
import { makeContract } from '../../../lib/criterion/domain';
import { presentContract } from '../../../lib/criterion/billing';
import { identity,HttpError,json,apiDefaults, apiRoute,readBody,runtime } from '../../../lib/criterion/server';
export const POST = apiRoute('/api/documents', async (req:Request) => {
 if(req.headers.get('x-criterion-claim')==='1'){
   const account=await identity();
   const {id}=z.object({id:z.string().uuid()}).parse(await readBody(req));
   const owner=await documentOwner(req,id);
   if(owner===account.userId){
     const [existing]=await getDb().select().from(documents).where(and(eq(documents.id,id),eq(documents.owner,owner)));
     if(existing)return json(await presentPaymentDocument(existing,owner));
     throw new HttpError(404,'Черновик не найден.');
   }
   // A bank reference is pinned to its original owner until verified mailbox sign-in.
   if(getDatabase().prepare('SELECT 1 FROM payment_orders WHERE document_id=? AND active_document IS NOT NULL').bind(id).first())
     throw new HttpError(409,'Откройте заказ через почту, указанную при оплате.');
   const [claimed]=await getDb().update(documents).set({owner:account.userId}).where(and(eq(documents.id,id),eq(documents.owner,owner),eq(documents.billingState,'unpaid'),or(isNull(documents.lockToken),lt(documents.lockUntil,Date.now())),sql`NOT EXISTS (SELECT 1 FROM payment_orders WHERE document_id=${id} AND active_document IS NOT NULL)`,sql`EXISTS (SELECT 1 FROM accounts WHERE id=${account.userId} AND status='active')`)).returning();
   if(!claimed)throw new HttpError(409,'Не удалось сохранить черновик. Повторите попытку.');
   return json(presentContract(claimed));
 }
 const user=req.headers.get('x-criterion-guest')==='1' ? await getAccount() : await identity();
 const guest=user?null:await guestSession(req,true);
 const data=z.object({kind:z.enum(['services','sale','lease','work','nda','other']),mode:z.enum(['form','ai']),title:z.string().max(160).optional()}).parse(await readBody(req));
 if(data.mode==='ai') requireAiContent(runtime());
 if(guest){
   await guestLimit(req,'create');
   if(process.env.CRITERION_GUEST_CLEANUP_ENABLED==='true') await expireGuests();
 }
 const doc=makeContract(data.kind,data.mode,data.title);doc.templateVersion=publishedVersion(doc.kind);const row={id:doc.id,owner:user?.userId??guest!.owner,title:doc.title,kind:doc.kind,stage:doc.stage,body:JSON.stringify(doc),revision:0,createdAt:doc.createdAt,updatedAt:doc.updatedAt,billingState:'unpaid',aiOperationsUsed:0};
 if(guest) {
   await getDb().insert(documents).values(row);
 } else if(!insertDocumentForActiveOwner(getDatabase(),row)) {
   throw new HttpError(401,'Войдите в аккаунт, чтобы создать договор.');
 }
 void recordServerGoal('contract_created',metrikaClientId(req.headers.get('cookie')));
 const response=json(guest?{...presentContract(row),guest:true}:presentContract(row),201);
 if(guest) response.headers.append('Set-Cookie',guest.cookie);
 return response;
});

export const { GET, HEAD, PUT, PATCH, DELETE, OPTIONS } = apiDefaults('/api/documents', ['POST']);
