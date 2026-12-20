import {syncVerifiedPurchases} from '../../../lib/criterion/checkout-email';
import {mailConfig} from '../../../lib/criterion/email-tokens';
import {mailReady} from '../../../lib/criterion/mail';
import {adminRoles} from '../../../lib/criterion/admin-access';
import {aiContentEnabled} from '../../../lib/criterion/ai-policy';
import {packageAvailability,latestServiceOrderSummaries} from '../../../lib/criterion/service-orders';
import { desc, eq } from 'drizzle-orm';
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
 const docs=await getDb().select({id:documents.id,title:documents.title,kind:documents.kind,stage:documents.stage,isTest:documents.isTest,billingState:documents.billingState,selectedPackage:documents.selectedPackage,updatedAt:documents.updatedAt,revision:documents.revision}).from(documents).where(eq(documents.owner,user.userId)).orderBy(desc(documents.updatedAt)).limit(200);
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
