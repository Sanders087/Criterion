import {syncVerifiedPurchases} from '../../../lib/criterion/checkout-email';
import {mailConfig} from '../../../lib/criterion/email-tokens';
import {mailReady} from '../../../lib/criterion/mail';
import {adminRoles} from '../../../lib/criterion/admin-access';
import {aiContentEnabled} from '../../../lib/criterion/ai-policy';
import {packageAvailability,latestServiceOrderSummaries} from '../../../lib/criterion/service-orders';
import {and,desc,eq,inArray,or,sql} from 'drizzle-orm';
import {serviceAccessSql} from '../../../lib/criterion/refund-access';
import {currentExpirySql} from '../../../lib/criterion/video-access';
import {hasVideoSql,completedSql} from '../../../lib/criterion/signature-status';
import { getDb } from '../../../db';
import { documents } from '../../../db/schema';
import { getAccount } from '../../../lib/criterion/auth';
import { json,apiDefaults, apiRoute,runtime,getMaterials } from '../../../lib/criterion/server';
import {checkoutReady} from '../../../lib/criterion/tbank';
export const GET = apiRoute('/api/workspace', async () => {
 const user=await getAccount();const ai=aiContentEnabled(runtime());
 const aiPaused=Boolean(runtime().OPENAI_API_KEY?.trim())&&!ai;
 const paymentTestMode=Boolean(runtime().TBANK_TERMINAL_KEY?.trim().endsWith('DEMO'))||runtime().TBANK_API_URL==='https://rest-api-test.tinkoff.ru/v2/';
 if(!user)return json({user:null,ai,aiPaused,paymentsReady:checkoutReady(runtime())&&mailReady(mailConfig()),paymentTestMode,packages:packageAvailability(),documents:[],materials:{prompt:'',template:'',sources:''}});
 if(user.emailVerified)syncVerifiedPurchases(user.userId);
 // Keep unfinished work and playable video reachable after guest expiry even if
 // the owner has created 200 newer documents. Never return another owner's rows.
 const db=getDb();
 const recent=db.select({id:documents.id}).from(documents).where(eq(documents.owner,user.userId))
   .orderBy(desc(documents.updatedAt),desc(documents.id)).limit(200);
 const ongoing=sql`${documents.id} IN (
   SELECT p.document_id FROM payment_orders p
   WHERE p.owner=${user.userId} AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED') AND (
     (EXISTS(SELECT 1 FROM order_reviews r WHERE r.order_id=p.id) AND NOT ${sql.raw(completedSql)})
     OR (${sql.raw(serviceAccessSql('video'))} AND ${sql.raw(hasVideoSql)}
       AND coalesce(${sql.raw(currentExpirySql)}>${Date.now()},1))
   )
 )`;
 const docs=await db.select({id:documents.id,title:documents.title,kind:documents.kind,stage:documents.stage,isTest:documents.isTest,billingState:documents.billingState,selectedPackage:documents.selectedPackage,updatedAt:documents.updatedAt,revision:documents.revision}).from(documents)
   .where(and(eq(documents.owner,user.userId),or(inArray(documents.id,recent),ongoing)))
   .orderBy(desc(documents.updatedAt),desc(documents.id));
 const orders=await latestServiceOrderSummaries(docs.map(doc=>doc.id), user.userId);
 const roles=adminRoles(user.userId);
 return json({user:{id:user.userId,name:user.displayName,email:user.email},ai,aiPaused,packages:packageAvailability(),orderOperator:roles.operator,staffPanel:roles.operator||roles.support||roles.admin,canManageTestOrders:roles.admin,documents:docs.map(doc=>{
   const order=orders.get(doc.id);
   const billingState=order?.access?.pending?'refund_pending':
     order?.paid&&order.access&&!order.access.contract?'refunded':doc.billingState;
   return {...doc,billingState,order};
 }),materials:await getMaterials(user.userId),paymentsReady:checkoutReady(runtime()),contractMailReady:mailReady(mailConfig()),paymentTestMode});
});

export const { POST, PUT, PATCH, DELETE, OPTIONS } = apiDefaults('/api/workspace', ['GET']);
