import { env } from '../runtime';
import { HttpError } from './server';
import { getServiceOrder, presentOrder } from './service-orders';
import type { ServiceOrder } from './packages';

export type TaskStep = 'signature' | 'video' | 'offer' | 'reschedule' | 'waiting' | 'scheduled' | 'finish' | 'done' | 'refunded';
export type TaskFilter = 'active' | 'all' | TaskStep;
export const taskSteps = ['signature','video','offer','reschedule','waiting','scheduled','finish','done','refunded'] as const;
const pageSize = 20;
export type TaskSummary = {
  id: string; title: string; email: string; packageName: string; step: TaskStep;
  paidAt: number; appointment: string | null; isTest:boolean;
};
export type TaskPage = { items: TaskSummary[]; asOf: number; page: number; hasMore: boolean };
export type TaskHistoryEvent = { id: string; action: string; actorName: string; at: number };
export type TaskDetail = {
  context: {title:string;email:string;paidAt:number};
  order: ServiceOrder; documentAvailable: boolean; history: TaskHistoryEvent[]; page: number; hasMore: boolean;
};

// Use only paid extended packages and their refunds. The same predicate is indexed by 0007.
const eligible = "p.status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED') AND json_extract(p.package_snapshot,'$.signature')=1";

const paidAtSql = "coalesce((SELECT min(e.created_at) FROM payment_events e WHERE e.order_id=p.id AND e.status='CONFIRMED'),p.created_at)";

export function taskQueue(filter: TaskFilter, search: string, page: number): TaskPage {
  const match = filter === 'all' ? '1' : filter === 'active' ? "step NOT IN ('done','refunded')" : 'step=?';
  const asOf = Date.now();
  const params: (number|string)[] = [asOf/1000, asOf/1000];
  const searchSql = search ? 'AND (instr(lower(p.id),?)>0 OR instr(criterion_lower(a.email),?)>0 OR instr(criterion_lower(d.title),?)>0)' : '';
  if (search) { const term=search.toLowerCase(); params.push(term,term,term); }
  if (match === 'step=?') params.push(filter);
  const rows = env.DB.prepare(`WITH queue AS (
    SELECT p.id, p.is_test AS isTest, coalesce(d.title,'Удалённый договор') AS title, coalesce(a.email,'') AS email,
      json_extract(p.package_snapshot,'$.name') AS packageName, p.consultation_at AS appointment,
      ${paidAtSql} AS paidAt,
      CASE
        WHEN p.status='REFUNDED' THEN 'refunded'
        WHEN p.signature_file IS NULL THEN 'signature'
        WHEN json_extract(p.package_snapshot,'$.video')=1 AND p.video_upload_id IS NULL AND p.video_url IS NULL THEN 'video'
        WHEN json_extract(p.package_snapshot,'$.consultationMinutes')>0 THEN CASE p.consultation_status
          WHEN 'completed' THEN 'done'
          WHEN 'offered' THEN CASE WHEN unixepoch(p.consultation_at,'subsec')<=? THEN 'reschedule' ELSE 'waiting' END
          WHEN 'scheduled' THEN CASE WHEN unixepoch(p.consultation_at,'subsec')+60*json_extract(p.package_snapshot,'$.consultationMinutes')<=?
            THEN 'finish' ELSE 'scheduled' END
          ELSE 'offer' END
        ELSE 'done' END AS step
    FROM payment_orders p LEFT JOIN documents d ON d.id=p.document_id AND d.owner=p.owner
    LEFT JOIN accounts a ON a.id=p.owner WHERE ${eligible} ${searchSql}
  ) SELECT * FROM queue WHERE ${match}
    ORDER BY CASE WHEN step IN ('finish','reschedule') THEN 0
      WHEN step IN ('signature','video','offer') THEN 1
      WHEN step IN ('waiting','scheduled') THEN 2 ELSE 3 END, paidAt, id
    LIMIT ? OFFSET ?`).bind(...params,pageSize+1,(page-1)*pageSize).all();
  const items = rows.results as (Omit<TaskSummary,'isTest'> & {isTest:number})[];
  return { items: items.slice(0,pageSize).map(row=>({...row,isTest:Boolean(row.isTest)})), asOf, page, hasMore: items.length > pageSize };
}

export function taskDetail(id: string, actor: string, page: number): TaskDetail {
  // An operator may also be a paying customer. The staff panel must never expose
  // a contract-only order or an unpaid attempt, even if the operator owns it.
  const scope = env.DB.prepare(`SELECT d.id IS NOT NULL AS hasDocument,
    coalesce(d.title,'Удалённый договор') AS title, coalesce(a.email,'') AS email, ${paidAtSql} AS paidAt
    FROM payment_orders p LEFT JOIN documents d ON d.id=p.document_id AND d.owner=p.owner
    LEFT JOIN accounts a ON a.id=p.owner WHERE p.id=? AND ${eligible}`).bind(id).first<TaskDetail['context'] & {hasDocument:number}>();
  if (!scope) throw new HttpError(404,'Задача не найдена.');
  const order = presentOrder(getServiceOrder(id,actor,true));
  const result = env.DB.prepare(`SELECT e.id,e.action,coalesce(a.email,'Удалённый аккаунт') AS actorName,e.created_at AS at
    FROM order_service_events e LEFT JOIN accounts a ON a.id=e.actor WHERE e.order_id=?
    ORDER BY e.created_at DESC,e.rowid DESC LIMIT ? OFFSET ?`).bind(id,pageSize+1,(page-1)*pageSize).all();
  const history = result.results as TaskHistoryEvent[];
  return { order, context:{title:scope.title,email:scope.email,paidAt:scope.paidAt}, documentAvailable: Boolean(scope.hasDocument), history: history.slice(0,pageSize), page, hasMore: history.length > pageSize };
}
