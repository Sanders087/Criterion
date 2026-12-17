import { recordServerGoal } from '../../../lib/server/metrika-goals';
import { metrikaClientId } from '../../../lib/metrika-purchases.mjs';
import { requireAiContent } from '../../../lib/criterion/ai-policy';
import { z } from 'zod';
import { getDatabase } from '../../../db/sqlite.mjs';
import { insertDocumentForActiveOwner } from '../../../db/owner-writes.mjs';
import { publishedVersion } from '../../../lib/criterion/published-templates';
import { makeContract } from '../../../lib/criterion/domain';
import { presentContract } from '../../../lib/criterion/billing';
import { identity,HttpError,json,apiDefaults, apiRoute,readBody,runtime } from '../../../lib/criterion/server';
export const POST = apiRoute('/api/documents', async (req:Request) => {
 const user=await identity();const data=z.object({kind:z.enum(['services','sale','lease','work','nda','other']),mode:z.enum(['form','ai']),title:z.string().max(160).optional()}).parse(await readBody(req));
 if(data.mode==='ai') requireAiContent(runtime());
 const doc=makeContract(data.kind,data.mode,data.title);doc.templateVersion=publishedVersion(doc.kind);const row={id:doc.id,owner:user.userId,title:doc.title,kind:doc.kind,stage:doc.stage,body:JSON.stringify(doc),revision:0,createdAt:doc.createdAt,updatedAt:doc.updatedAt,billingState:'unpaid',aiOperationsUsed:0};
 if (!insertDocumentForActiveOwner(getDatabase(),row)) throw new HttpError(401,'Войдите в аккаунт, чтобы создать договор.');
 void recordServerGoal('contract_created',metrikaClientId(req.headers.get('cookie')));
 return json(presentContract(row),201);
});

export const { GET, HEAD, PUT, PATCH, DELETE, OPTIONS } = apiDefaults('/api/documents', ['POST']);
