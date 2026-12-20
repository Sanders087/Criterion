import {documentOwner} from '../../../../lib/criterion/guest';
import {z} from 'zod';
import {json,apiDefaults,apiRoute,readBody,HttpError} from '../../../../lib/criterion/server';
import {sameOrigin} from '../../../../lib/criterion/request-security';
import {PACKAGE_IDS} from '../../../../lib/criterion/packages';
import {selectPackage} from '../../../../lib/criterion/payments';
export const POST=apiRoute('/api/payments/package',async (request:Request)=>{
 if(!sameOrigin(request))throw new HttpError(403,'Запрос должен исходить из этого приложения.');
 const data=z.object({documentId:z.string().uuid(),packageId:z.enum(PACKAGE_IDS),acknowledge:z.literal(true),offerKey:z.string().regex(/^[0-9a-f]{64}$/).optional()}).strict().parse(await readBody(request));
 return json(await selectPackage(data.documentId,await documentOwner(request,data.documentId),data.packageId,data.offerKey));
});

export const {GET,HEAD,PUT,PATCH,DELETE,OPTIONS}=apiDefaults('/api/payments/package',['POST']);
