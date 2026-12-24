import {z} from 'zod';
import {env} from '../runtime';
import {HttpError} from './app-error';
import {getReview,reviewAccess} from './order-review';
import type {Section} from './domain';

export type ReviewContent={title:string;sections:Section[]};
export type WorkingCopy=ReviewContent&{revision:number;updatedAt:number};
const printable=(s:string)=>s.isWellFormed()&&!/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/u.test(s);
export const draftInput=z.object({
  requestId:z.string().uuid(),revision:z.number().int().nonnegative(),
  title:z.string().min(1).max(160).refine(s=>!!s.trim()&&printable(s)),
  sections:z.array(z.object({
    id:z.string().min(1).max(100),
    title:z.string().max(200).refine(printable),
    content:z.string().max(18000).refine(printable),
  }).strict()).min(1).max(30).refine(rows=>rows.some(row=>row.content.trim())),
}).strict();

function conflict(){
  return new HttpError(409,'Редакция уже изменилась. Скопируйте свои правки и загрузите актуальный текст.');
}
export function editAccess(id:string,actor:string){
  const row=reviewAccess(id,actor);
  if(row.reviewer_id!==actor || row.owner===actor)throw new HttpError(404,'Договор недоступен.');
  if(row.review_state!=='working')throw new HttpError(409,'Редактирование доступно только во время проверки.');
  if(row.changes_requested)throw new HttpError(409,'Договор на доработке у клиента. Дождитесь новой версии.');
  const paid=env.DB.prepare("SELECT 1 FROM documents WHERE owner=? AND id=? AND billing_state='paid'")
    .bind(row.owner,row.document_id).first();
  if(!paid)throw new HttpError(404,'Договор недоступен.');
  return row;
}
function privateCopy(id:string){
  return env.DB.prepare('SELECT revision,body,updated_at,request_id FROM review_drafts WHERE order_id=?')
    .bind(id).first<{revision:number;body:string;updated_at:number;request_id:string}>();
}
export function loadEditor(id:string,actor:string){
  const row=editAccess(id,actor);
  const original=getReview(id,actor).snapshot!;
  const saved=privateCopy(id);
  const draft:WorkingCopy=saved
    ? {...JSON.parse(saved.body) as ReviewContent,revision:saved.revision,updatedAt:saved.updated_at}
    : {title:original.title,sections:original.sections,revision:0,updatedAt:row.submitted_at!};
  const approval=env.DB.prepare('SELECT revision,number,confirmed_at AS confirmedAt FROM review_approvals WHERE order_id=? AND revision=?')
    .bind(id,draft.revision).first<{revision:number;number:number;confirmedAt:number}>();
  return {draft,original,...(approval?{approval}:{})};
}

export function saveEditor(id:string,actor:string,data:z.infer<typeof draftInput>){
  const db=env.DB;
  return db.writeTransaction(()=>{
    const {original,approval}=loadEditor(id,actor);
    if(approval)throw new HttpError(409,'Выдача этой редакции уже подтверждена.');
    const previous=privateCopy(id);
    const {revision,requestId,title,sections}=data;
    if(original.sections.length!==sections.length || sections.some((s,i)=>s.id!==original.sections[i].id||
      (original.sections[i].title.trim()&&!s.title.trim())))throw new HttpError(400,'Сохраните состав, порядок и заголовки разделов.');
    const body=JSON.stringify({title,sections});
    if(previous?.request_id===requestId){
      if(previous.revision!==revision+1 || previous.body!==body)throw conflict();
      return {draft:{title,sections,revision:previous.revision,updatedAt:previous.updated_at}};
    }
    if(revision!==(previous?.revision??0))throw conflict();
    const updatedAt=Date.now();
    const result=db.prepare(`INSERT INTO review_drafts(order_id,revision,body,request_id,updated_at,updated_by)
      VALUES (?,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET revision=excluded.revision,body=excluded.body,
        request_id=excluded.request_id,updated_at=excluded.updated_at,updated_by=excluded.updated_by
        WHERE review_drafts.revision=?`).bind(id,revision+1,body,requestId,updatedAt,actor,revision).run();
    if(result.meta.changes!==1)throw conflict();
    return {draft:{title,sections,revision:revision+1,updatedAt}};
  });
}
