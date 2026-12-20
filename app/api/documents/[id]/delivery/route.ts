import {apiDefaults,apiRoute,HttpError,json,readBody} from '../../../../../lib/criterion/server';
import {sameOrigin} from '../../../../../lib/criterion/request-security';
import {reportAddress,requestInput} from '../../../../../lib/criterion/delivery-support';
import {documentOwner} from '../../../../../lib/criterion/guest';

const path='/api/documents/[id]/delivery';
type Context={params:Promise<{id:string}>};
export const POST=apiRoute(path,async(req:Request,context:Context)=>{
  if(!sameOrigin(req))throw new HttpError(403,'Недопустимый источник запроса.');
  const {id}=await context.params;
  const input=requestInput.parse(await readBody(req));
  return json(reportAddress(id,await documentOwner(req,id),input));
});
export const {GET,HEAD,PUT,PATCH,DELETE,OPTIONS}=apiDefaults(path,['POST']);
