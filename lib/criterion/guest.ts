import {and,eq,lt,like,isNull,or} from 'drizzle-orm';
import {getDb} from '../../db';
import {documents} from '../../db/schema';
import {digest,getAccount,randomToken} from './auth';
import {HttpError} from './app-error';
import {clientAddress} from './request-security';
import {checkLimit} from './rate-limit';

const key='__Host-criterion_guest';
const day=86400000;
export async function guestSession(req:Request,create=false){
  const existing=req.headers.get('cookie')?.split(';').map(s=>s.trim()).find(s=>s.startsWith(key+'='))?.slice(key.length+1);
  const token=existing&&/^[a-f0-9]{64}$/.test(existing)?existing:create?randomToken():null;
  if(!token)return null;
  return {owner:'guest:'+await digest(token),cookie:key+'='+token+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400'};
}
export async function guestLimit(req:Request,action:string){
  const ip=clientAddress(req);
  await checkLimit('draft:'+action+':'+ip,'auth_address',action==='message'?60:8,3600000,Date.now(),ip!=='unknown');
}
const cutoff=()=>new Date(Date.now()-day).toISOString();
export async function expireGuests(){
  await getDb().delete(documents).where(and(like(documents.owner,'guest:%'),eq(documents.billingState,'unpaid'),lt(documents.createdAt,cutoff()),or(isNull(documents.lockToken),lt(documents.lockUntil,Date.now()))));
}
export async function documentOwner(req:Request,id:string){
  const guest=await guestSession(req);
  if(guest){
    const [row]=await getDb().select({created:documents.createdAt}).from(documents).where(and(eq(documents.id,id),eq(documents.owner,guest.owner),eq(documents.billingState,'unpaid')));
    if(row&&row.created>cutoff())return guest.owner;
  }
  const user=await getAccount();
  if(!user)throw new HttpError(401,'Сессия истекла. Войдите или начните новый договор.');
  return user.userId;
}
