import {sameReviewText} from './review-diff';
import {serviceAccessSql} from './refund-access';
import {env} from '../runtime';
import {HttpError} from './app-error';
import type {ReviewFields,ReviewHandoff,ReviewSnapshot} from './order-review';
import type {ReviewContent,WorkingCopy} from './review-editor';

// A settled partial refund may permanently remove editing while keeping the
// paid review. In that case the reviewer can finish the last submitted text.
export const openRequestSql=`EXISTS(SELECT 1 FROM review_handoffs h
  WHERE h.order_id=r.order_id AND h.handoff=r.handoff AND h.change_id IS NOT NULL)`;
export const changesRequestedSql=`(${openRequestSql} AND ${serviceAccessSql('contract')} AND ${serviceAccessSql('review')})`;

export const staleHandoff=()=>new HttpError(409,'Договор или состояние проверки изменились. Обновите заказ.');

export function handoffHistory(id:string,current:number,reviewer:boolean,before=current){
  type Details={reason:string|null;draft:string|null};
  type Archive=Details&{handoff:number;submitted_at:number;snapshot:string};
  const details=(entry:Details)=>({
    ...(entry.reason?{reason:entry.reason}:{}),
    ...(entry.draft?{draft:JSON.parse(entry.draft) as WorkingCopy}:{}),
  });
  // Keep the private draft out of the customer's query, including on retries.
  const columns=reviewer?'reason,draft':'reason,NULL AS draft';
  const active=env.DB.prepare(`SELECT ${columns} FROM review_handoffs WHERE order_id=? AND handoff=?`)
    .bind(id,current).first<Details>();
  const entries=env.DB.prepare(`SELECT handoff,submitted_at,snapshot,${columns}
    FROM review_handoffs WHERE order_id=? AND handoff<? ORDER BY handoff DESC LIMIT 3`)
    .bind(id,Math.min(current,before)).all().results as Archive[];
  const history:ReviewHandoff[]=entries.reverse().map(entry=>({
    handoff:entry.handoff,submittedAt:entry.submitted_at,
    snapshot:JSON.parse(entry.snapshot) as ReviewSnapshot,...details(entry),
  }));
  const hasEarlier=history.length===3&&!!env.DB.prepare('SELECT 1 FROM review_handoffs WHERE order_id=? AND handoff<? LIMIT 1')
    .bind(id,history[0].handoff).first();
  return {history,hasEarlier,...(active?details(active):{})};
}

// Called inside the same write transaction as the state change and chat event.
// For a rework request, keep this entry as the open request until the customer
// explicitly submits a new snapshot. Never read unsubmitted customer versions here.
export function archiveHandoff(id:string,change?:{requestId:string;reason:string;revision:number}){
  const db=env.DB;
  const draft=change&&db.prepare(`SELECT d.revision,d.body,d.updated_at,r.snapshot FROM review_drafts d
    JOIN order_reviews r USING(order_id) WHERE d.order_id=?`)
    .bind(id).first<{revision:number;body:string;updated_at:number;snapshot:string}>();
  // A positive revision can also be the automatically reset editor.
  // Keep the concurrency token without presenting that copy as reviewer edits.
  let archived:string|null=null;
  if(draft){
    const body=JSON.parse(draft.body) as ReviewContent;
    const original=JSON.parse(draft.snapshot) as ReviewSnapshot;
    if(body.title!==original.title||JSON.stringify(body.sections)!==JSON.stringify(original.sections))
      archived=JSON.stringify({...body,revision:draft.revision,updatedAt:draft.updated_at});
  }
  const result=db.prepare(`INSERT INTO review_handoffs
    (order_id,handoff,snapshot,submitted_at,request_id,change_id,reason,draft,draft_revision)
    SELECT order_id,handoff,snapshot,submitted_at,request_id,?,?,?,? FROM order_reviews
    WHERE order_id=? AND snapshot IS NOT NULL AND submitted_at IS NOT NULL
    ON CONFLICT DO NOTHING`)
    .bind(change?.requestId??null,change?.reason??null,archived,change?.revision??null,id).run();
  if(!result.meta.changes)throw staleHandoff();
  db.prepare('DELETE FROM review_previews WHERE order_id=?').bind(id).run();
}

export function requireNewHandoff(id:string,row:ReviewFields,requestId:string,snapshot:ReviewSnapshot){
  if(env.DB.prepare('SELECT 1 FROM review_handoffs WHERE order_id=? AND request_id=?').bind(id,requestId).first())
    throw staleHandoff();
  if(row.review_state==='submitted'){
    archiveHandoff(id);
    return;
  }
  const last=env.DB.prepare(`SELECT snapshot,draft_revision FROM review_handoffs
    WHERE order_id=? AND handoff=? AND change_id IS NOT NULL`)
    .bind(id,row.handoff).first<{snapshot:string;draft_revision:number}>();
  if(!last||last.draft_revision!==row.draft_revision)throw staleHandoff();
  if(sameReviewText(snapshot,JSON.parse(last.snapshot) as ReviewSnapshot))
    throw new HttpError(409,'В этой версии нет изменений. Сначала внесите правки в договор.');
}

// Never restart at revision zero. An old editor tab may still have the same
// section identifiers and must not overwrite the newly submitted snapshot.
export function replaceDraft(id:string,reviewer:string,revision:number,snapshot:ReviewContent,now:number){
  const body=JSON.stringify({title:snapshot.title,sections:snapshot.sections});
  const result=env.DB.prepare(`INSERT INTO review_drafts(order_id,revision,body,request_id,updated_at,updated_by)
    VALUES(?,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET revision=excluded.revision,body=excluded.body,
    request_id=excluded.request_id,updated_at=excluded.updated_at,updated_by=excluded.updated_by
    WHERE review_drafts.revision=?`).bind(id,revision+1,body,crypto.randomUUID(),now,reviewer,revision).run();
  if(!result.meta.changes)throw staleHandoff();
}

// Called only on the first permanent withdrawal of customer editing. Keep
// the reviewer's work, but invalidate editor tabs opened before the refund.
export function continuePaidReview(id:string,now:number){
  const row=env.DB.prepare(`SELECT r.reviewer_id,coalesce(d.body,r.snapshot) AS body,coalesce(d.revision,0) AS revision
    FROM order_reviews r LEFT JOIN review_drafts d ON d.order_id=r.order_id
    WHERE r.order_id=? AND r.state='working' AND ${openRequestSql}`)
    .bind(id).first<{reviewer_id:string;body:string;revision:number}>();
  if(!row)return false;
  replaceDraft(id,row.reviewer_id,row.revision,JSON.parse(row.body) as ReviewContent,now);
  return true;
}
