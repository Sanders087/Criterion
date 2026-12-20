import {createHash} from 'node:crypto';
import {z} from 'zod';
import {env} from '../runtime';
import {HttpError} from './app-error';
import {reviewAccess} from './order-review';
import {loadEditor,type ReviewContent} from './review-editor';

export const confirmation=z.object({
  token:z.string().uuid(),revision:z.number().int().nonnegative(),requestId:z.string().uuid(),confirm:z.literal(true),
}).strict();
type Confirmation=z.infer<typeof confirmation>;
type Approval={number:number;revision:number;confirmedAt:number};
type Prepared=ReviewContent&{number:number;revision:number;sourceVersion:number;recipient:string;isTest:boolean};
const stale=()=>new HttpError(409,'Предпросмотр устарел. Откройте актуальную редакцию и снова проверьте получателя.');

export function recipientForOrder(id:string){
  // Use only the checkout account, including after a guest signs in. Ignore the receipt address.
  const row=env.DB.prepare(`SELECT a.email FROM payment_orders p
    LEFT JOIN checkout_emails c ON c.order_id=p.id
    JOIN accounts a ON a.id=coalesce(c.account_id,p.owner) AND a.status='active'
    WHERE p.id=? AND (c.order_id IS NULL OR (a.email=c.email AND (p.owner=a.id OR p.owner LIKE 'guest:%')))`)
    .bind(id).first<{email:string}>();
  if(!row||!z.string().email().max(254).safeParse(row.email).success)throw stale();
  return row.email;
}
function current(id:string,actor:string,revision:number):Prepared{
  const {draft,original,approval}=loadEditor(id,actor);
  if(draft.revision!==revision||approval)throw stale();
  const number=env.DB.prepare('SELECT coalesce(max(number),0)+1 AS n FROM review_approvals WHERE order_id=?')
    .bind(id).first<{n:number}>()!.n;
  const isTest=Boolean(reviewAccess(id,actor).is_test);
  return {number,revision,sourceVersion:original.number,recipient:recipientForOrder(id),isTest,
    title:draft.title,sections:draft.sections};
}
const digest=(prepared:Prepared)=>createHash('sha256').update(JSON.stringify(prepared)).digest('hex');

export function previewIssue(id:string,actor:string,revision:number){
  const db=env.DB;
  return db.writeTransaction(()=>{
    const data=current(id,actor,revision);
    const token=crypto.randomUUID();
    db.prepare(`INSERT INTO review_previews(order_id,token,reviewer_id,revision,number,digest,expires_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET token=excluded.token,reviewer_id=excluded.reviewer_id,
        revision=excluded.revision,number=excluded.number,digest=excluded.digest,expires_at=excluded.expires_at`)
      .bind(id,token,actor,revision,data.number,digest(data),Date.now()+15*60_000).run();
    return {preview:{...data,token}};
  });
}

export function prepareIssue(id:string,actor:string,input:Confirmation):{approval:Approval}|{data:Prepared}{
  const scope=reviewAccess(id,actor);
  if(scope.reviewer_id!==actor||scope.owner===actor)throw new HttpError(404,'Проверка недоступна.');
  const db=env.DB;
  const old=db.prepare(`SELECT number,revision,token,confirmed_at AS confirmedAt FROM review_approvals
    WHERE order_id=? AND reviewer_id=? AND request_id=?`).bind(id,actor,input.requestId).first<Approval&{token:string}>();
  if(old){
    if(old.token!==input.token || old.revision!==input.revision)throw stale();
    return {approval:{number:old.number,revision:old.revision,confirmedAt:old.confirmedAt}};
  }
  const preview=db.prepare(`SELECT digest FROM review_previews WHERE order_id=? AND reviewer_id=? AND token=?
    AND revision=? AND expires_at>?`).bind(id,actor,input.token,input.revision,Date.now()).first<{digest:string}>();
  if(!preview)throw stale();
  const data=current(id,actor,input.revision);
  if(preview.digest!==digest(data))throw stale();
  return {data};
}

export function confirmIssue(id:string,actor:string,input:Confirmation){
  const db=env.DB;
  return db.writeTransaction(()=>{
    const checked=prepareIssue(id,actor,input);
    if('approval' in checked)return checked;
    const {number,revision,recipient,title,sections}=checked.data;
    const confirmedAt=Date.now();
    db.prepare(`INSERT INTO review_approvals(order_id,number,revision,reviewer_id,recipient,token,request_id,confirmed_at,body)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(id,number,revision,actor,recipient,input.token,input.requestId,confirmedAt,JSON.stringify({title,sections})).run();
    db.prepare('DELETE FROM review_previews WHERE order_id=?').bind(id).run();
    db.prepare("INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,'review_confirmed',?)")
      .bind(crypto.randomUUID(),id,actor,confirmedAt).run();
    return {approval:{number,revision,confirmedAt}};
  });
}
