import {env} from '../runtime';
import {and,eq,lt,like,isNull,or,sql} from 'drizzle-orm';
import {getDb} from '../../db';
import {documents} from '../../db/schema';
import {digest,getAccount,randomToken} from './auth';
import {HttpError} from './app-error';
import {clientAddress} from './request-security';
import {checkLimit} from './rate-limit';

const key='__Host-criterion_guest';
const day=86400000;
export const clearGuestCookie=()=>key+'=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';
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
  await getDb().delete(documents).where(and(like(documents.owner,'guest:%'),eq(documents.billingState,'unpaid'),lt(documents.createdAt,cutoff()),sql`NOT EXISTS (SELECT 1 FROM payment_orders WHERE document_id=${documents.id} AND active_document IS NOT NULL)`,or(isNull(documents.lockToken),lt(documents.lockUntil,Date.now()))));
}
export async function documentOwner(req:Request,id:string){
  const guest=await guestSession(req);
  if(guest){
    const row=env.DB.prepare(`SELECT d.created_at,d.billing_state,a.status,c.account_id FROM documents d
      LEFT JOIN payment_orders p ON p.owner=d.owner AND (p.active_document=d.id OR
        (d.billing_state='refunded' AND p.document_id=d.id AND p.status='REFUNDED'
          AND EXISTS (SELECT 1 FROM order_reviews r WHERE r.order_id=p.id AND r.state<>'waiting')))
      LEFT JOIN checkout_emails c ON c.order_id=p.id
      LEFT JOIN accounts a ON a.id=c.account_id
      WHERE d.id=? AND d.owner=? AND d.is_test=0`).bind(id,guest.owner)
      .first<{created_at:string,billing_state:string,status:string|null,account_id:string|null}>();
    if(row?.account_id){
      const active=await getAccount();
      if(active&&active.userId!==row.account_id)throw new HttpError(404,'Документ не найден.');
    }
    if(row&&row.created_at>cutoff()&&(!row.status||row.status==='active')&&
       (row.billing_state==='unpaid'||row.status==='active'))return guest.owner;
  }
  const user=await getAccount();
  if(!user)throw new HttpError(401,'Сессия истекла. Войдите или начните новый договор.');
  return user.userId;
}
