import {createHash} from 'node:crypto';
import {z} from 'zod';
import {env} from '../runtime';
import {HttpError} from './app-error';
import {reviewAccess,summary} from './order-review';
import {chatEvent} from './chat-events';

export const hashFile=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
export const correction=z.object({
  requestId:z.string().uuid(),number:z.number().int().positive(),reason:z.string().trim().min(5).max(1000),
}).strict();
const unavailable=()=>new HttpError(404,'Комплект недоступен.');

export function issueList(id:string,actor:string){
  reviewAccess(id,actor);
  const rows=env.DB.prepare(`SELECT i.number,a.revision,a.confirmed_at AS confirmedAt,i.docx_hash AS docxHash,i.pdf_hash AS pdfHash
    FROM review_issues i JOIN review_approvals a USING(order_id,number) WHERE i.order_id=? ORDER BY i.number DESC`)
    .bind(id).all();
  return {issues:rows.results};
}

export function downloadIssue(id:string,actor:string,edition:string,format:string){
  reviewAccess(id,actor);
  if(!/^[1-9]\d{0,8}$/.test(edition)||(format!=='pdf'&&format!=='word'))throw unavailable();
  const pdf=format==='pdf';
  const columns=pdf?'pdf AS bytes,pdf_hash AS digest':'docx AS bytes,docx_hash AS digest';
  const file=env.DB.prepare('SELECT '+columns+' FROM review_issues WHERE order_id=? AND number=?')
    .bind(id,Number(edition)).first<{bytes:Uint8Array;digest:string}>();
  if(!file||hashFile(file.bytes)!==file.digest)throw unavailable();
  return new Response(file.bytes as BodyInit,{headers:{
    'Content-Type':pdf?'application/pdf':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Content-Disposition':'attachment; filename="Criterion-R'+edition+(pdf?'.pdf':'.docx')+'"',
    'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'; sandbox",'Cross-Origin-Resource-Policy':'same-origin',
  }});
}

export function correctIssue(id:string,actor:string,input:z.infer<typeof correction>){
  const db=env.DB;
  return db.writeTransaction(()=>{
    const row=reviewAccess(id,actor);
    if(row.reviewer_id!==actor||row.owner===actor)throw unavailable();
    const previous=db.prepare('SELECT number,reason,reviewer_id FROM review_corrections WHERE order_id=? AND request_id=?')
      .bind(id,input.requestId).first<{number:number;reason:string;reviewer_id:string}>();
    if(previous&&previous.number===input.number&&previous.reason===input.reason&&previous.reviewer_id===actor)
      return {review:summary(row,actor,row.access)};
    const last=db.prepare(`SELECT a.number,a.revision,a.body FROM review_approvals a JOIN review_issues i USING(order_id,number)
      WHERE a.order_id=? ORDER BY a.number DESC LIMIT 1`).bind(id).first<{number:number;revision:number;body:string}>();
    if(previous||row.review_state!=='issued'||!last||last.number!==input.number)
      throw new HttpError(409,'Комплект изменился. Обновите заказ.');
    const now=Date.now();
    // Never use the customer's live document or overwrite a released edition.
    db.prepare(`INSERT INTO review_corrections(order_id,number,reason,request_id,reviewer_id,created_at)
      VALUES(?,?,?,?,?,?)`).bind(id,last.number,input.reason,input.requestId,actor,now).run();
    db.prepare(`INSERT INTO review_drafts(order_id,revision,body,request_id,updated_at,updated_by)
      VALUES (?,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET revision=excluded.revision,body=excluded.body,
        request_id=excluded.request_id,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
      .bind(id,last.revision+1,last.body,crypto.randomUUID(),now,actor).run();
    db.prepare("UPDATE order_reviews SET state='working' WHERE order_id=?").bind(id).run();
    db.prepare('UPDATE payment_orders SET fulfillment_revision=fulfillment_revision+1,updated_at=? WHERE id=?').bind(now,id).run();
    db.prepare("INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,'correction',?)")
      .bind(crypto.randomUUID(),id,actor,now).run();
    chatEvent(id,'correction',now);
    const updated=reviewAccess(id,actor);
    return {review:summary(updated,actor,updated.access)};
  });
}
