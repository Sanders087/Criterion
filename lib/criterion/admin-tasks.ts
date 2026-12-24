import {handoffStatus,type HandoffStatus} from './handoff-mail';
import {deadlineWarningMs} from './deadlines';
import {calendarEnabled} from './schedule-store';
import {completedSql,needsReviewSql,needsVideoSql,needsConsultationSql} from './signature-status';
import {pausedSql,serviceAccessSql} from './refund-access';
import {unreadSql} from './chat-events';
import {changesRequestedSql} from './review-handoffs';
import {activeReviewer,adminRoles} from './admin-access';
import { env } from '../runtime';
import { HttpError } from './server';
import { getServiceOrder, presentOrder } from './service-orders';
import type { ServiceOrder } from './packages';

export const taskSteps = ['version','submitted','working','rework','signature','video','offer','reschedule','waiting','scheduled','finish','no_show','manual_review','refund_pending','done','refunded'] as const;
export type TaskStep = typeof taskSteps[number];
export type TaskFilter = 'active' | 'all' | 'soon' | 'overdue' | 'awaiting_client' | TaskStep;
export type TaskPackage = 'all' | 'video' | 'consultation';
export type TaskSort = 'priority' | 'activity';
const pageSize = 20;
const dueSoonMs = deadlineWarningMs;
export type TaskSummary = {
  bookingEnabled?:boolean;
  id: string; title: string; email: string; packageName: string; step: TaskStep;
  unread:number; paidAt: number; appointment: string | null; isTest:boolean; dueAt:number|null; dueSoon:boolean;
};
export type TaskPage = { awaitingClientCount:number; canViewSlots?:boolean; canPublishSlots?:boolean; items: TaskSummary[]; asOf: number; page: number; hasMore: boolean };
export type TaskHistoryEvent = { id: string; action: string; actorName: string; at: number };
export type TaskDetail = {
  handoff?:HandoffStatus;
  context: {title:string;email:string;paidAt:number};
  asOf:number; dueSoon:boolean;
  order: ServiceOrder; documentAvailable: boolean; history: TaskHistoryEvent[]; page: number; hasMore: boolean;
};

// Use only paid extended packages and their refunds. The same predicate is indexed by 0007.
const eligible = "p.status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED') AND json_extract(p.package_snapshot,'$.signature')=1";

const paidAtSql = "coalesce(r.paid_at,(SELECT min(e.created_at) FROM payment_events e WHERE e.order_id=p.id AND e.status='CONFIRMED'),p.created_at)";
const taskTables = `FROM payment_orders p LEFT JOIN documents d ON d.id=p.document_id AND d.owner=p.owner
  LEFT JOIN order_reviews r ON r.order_id=p.id
  LEFT JOIN accounts a ON a.id=p.owner
  LEFT JOIN checkout_emails c ON c.order_id=p.id AND p.owner LIKE 'guest:%'`;

export function taskQueue(filter: TaskFilter, search: string, page: number, packageId:TaskPackage='all', sort:TaskSort='priority', actor?:string): TaskPage {
  // Split overdue work from orders still awaiting the customer's explicit choice.
  // This is a view over the saved clock. It must not change the payment or review.
  const match = filter==='awaiting_client' ? 'awaitingClient' :
    filter==='soon' ? 'dueSoon AND dueAt>?' : filter==='overdue' ? 'dueSoon AND dueAt<=? AND NOT awaitingClient' :
    filter === 'all' ? '1' : filter === 'active' ? "step NOT IN ('done','refunded') AND NOT awaitingClient" : 'step=?';
  const asOf = Date.now();
  const reviewer=actor&&activeReviewer(actor)?actor:'';
  const params: (number|string)[] = [reviewer,asOf/1000, asOf/1000];
  const packageSql = packageId==='all' ? '' : "AND json_extract(p.package_snapshot,'$.id')=?";
  if (packageSql) params.push(packageId);
  const searchSql = search ? "AND (instr(lower(p.id),?)>0 OR instr(criterion_lower(coalesce(a.email,c.email,'')),?)>0 OR instr(criterion_lower(d.title),?)>0)" : '';
  if (search) { const term=search.toLowerCase(); params.push(term,term,term); }
  params.push(asOf + dueSoonMs,asOf);
  if (match === 'step=?') params.push(filter);
  else if(filter==='soon'||filter==='overdue')params.push(asOf);
  const sortSql = sort==='activity' ? 'activity DESC' : `dueSoon DESC, CASE WHEN dueSoon THEN dueAt END,
    CASE WHEN step IN ('finish','reschedule','manual_review') THEN 0
      WHEN step IN ('submitted','working','signature','video','offer') THEN 1
      WHEN step IN ('version','rework','waiting','scheduled') THEN 2 ELSE 3 END`;
  const rows = env.DB.prepare(`WITH queue AS (
    SELECT p.id, p.is_test AS isTest, coalesce(d.title,'Удалённый договор') AS title, coalesce(a.email,c.email,'') AS email,
      json_extract(p.package_snapshot,'$.name') AS packageName,
      CASE WHEN ${serviceAccessSql('consultation')} THEN p.consultation_at END AS appointment,
      ${paidAtSql} AS paidAt, r.due_at AS dueAt,
      r.reviewer_id AS reviewerId,
      CASE WHEN r.reviewer_id=? THEN ${unreadSql('reviewer')} ELSE 0 END AS unread,
      max(p.updated_at,coalesce(r.submitted_at,0),coalesce((SELECT m.created_at FROM order_messages m WHERE m.order_id=p.id ORDER BY m.seq DESC LIMIT 1),0),coalesce((SELECT max(e.created_at) FROM order_service_events e WHERE e.order_id=p.id),0)) AS activity,
      CASE
        WHEN p.status='REFUNDED' THEN 'refunded'
        WHEN ${pausedSql()} THEN 'refund_pending'
        WHEN ${completedSql} THEN 'done'
        WHEN p.consultation_status IN ('no_show','manual_review') AND ${serviceAccessSql('consultation')} THEN p.consultation_status
        WHEN r.state='waiting' THEN 'version'
        WHEN r.state='working' AND ${changesRequestedSql} THEN 'rework'
        WHEN r.state IN ('submitted','working') AND ${serviceAccessSql('review')} THEN r.state
        WHEN ${needsReviewSql} THEN 'signature'
        WHEN ${needsVideoSql} THEN 'video'
        WHEN ${needsConsultationSql} THEN CASE p.consultation_status
          WHEN 'completed' THEN 'done'
          WHEN 'offered' THEN CASE WHEN unixepoch(p.consultation_at,'subsec')<=? THEN 'reschedule' ELSE 'waiting' END
          WHEN 'scheduled' THEN CASE WHEN unixepoch(p.consultation_at,'subsec')+60*json_extract(p.package_snapshot,'$.consultationMinutes')<=?
            THEN 'finish' ELSE 'scheduled' END
          ELSE 'offer' END
        ELSE 'done' END AS step
    ${taskTables} WHERE ${eligible} ${packageSql} ${searchSql}
  ), classified AS (
    SELECT *,dueAt IS NOT NULL AND dueAt<=? AND step NOT IN ('done','refunded','refund_pending') AS dueSoon,
      step='version' AND dueAt IS NOT NULL AND dueAt<=? AS awaitingClient
    FROM queue
  ), selected AS (
    SELECT * FROM classified WHERE ${match} ORDER BY ${sortSql}, paidAt, id LIMIT ? OFFSET ?
  ) SELECT id,isTest,title,email,unread,packageName,appointment,paidAt,dueAt,step,reviewerId,dueSoon,awaitingClientCount
    FROM (SELECT count(*) AS awaitingClientCount FROM classified WHERE awaitingClient)
    LEFT JOIN selected ON 1 ORDER BY ${sortSql}, paidAt, id`).bind(...params,pageSize+1,(page-1)*pageSize).all();
  // The left join retains the count even on an empty page.
  type Row=Omit<TaskSummary,'isTest'|'dueSoon'> & {isTest:number;dueSoon:number;reviewerId:string|null;awaitingClientCount:number};
  const items=(rows.results as Row[]).filter(row=>row.id!=null);
  const enabled=calendarEnabled();
  const canPublish=enabled&&!!reviewer;
  const canView=canPublish||(enabled&&actor&&adminRoles(actor).admin);
  const awaitingClientCount=Number(rows.results[0]?.awaitingClientCount??0);
  return { awaitingClientCount,...(canView?{canViewSlots:true}:{}),...(canPublish?{canPublishSlots:true}:{}),
    items:items.slice(0,pageSize).map(row=>({
      id:row.id,title:row.title,email:row.email,packageName:row.packageName,step:row.step,
      paidAt:row.paidAt,dueAt:row.dueAt,appointment:row.appointment,unread:row.unread,
      ...(canPublish&&row.reviewerId===actor&&row.step==='offer'?{bookingEnabled:true}:{}),
      isTest:Boolean(row.isTest),dueSoon:Boolean(row.dueSoon)})),asOf,page,hasMore:items.length>pageSize };
}

export function taskDetail(id: string, actor: string, page: number): TaskDetail {
  // An operator may also be a paying customer. The staff panel must never expose
  // a contract-only order or an unpaid attempt, even if the operator owns it.
  const scope = env.DB.prepare(`SELECT d.id IS NOT NULL AS hasDocument, r.snapshot IS NOT NULL AS hasSnapshot, p.owner,
    coalesce(d.title,'Удалённый договор') AS title, coalesce(a.email,c.email,'') AS email, ${paidAtSql} AS paidAt
    ${taskTables} WHERE p.id=? AND ${eligible}`).bind(id).first<TaskDetail['context'] & {hasDocument:number;hasSnapshot:number;owner:string}>();
  if (!scope) throw new HttpError(404,'Задача не найдена.');
  const order = presentOrder(getServiceOrder(id,actor,true),actor);
  const asOf = Date.now();
  const activeService=order.access?.review||order.access?.consultation||order.access?.video;
  const dueSoon = Boolean(activeService && !order.complete && order.review && order.review.dueAt <= asOf + dueSoonMs);
  const documentAvailable = order.review
    ? Boolean(activeService && order.review.canReview && order.review.status!=='waiting' && scope.hasSnapshot)
    : Boolean(activeService && scope.hasDocument && (scope.owner!==actor || (order.access?.contract && order.access.review)));
  if (order.review && !documentAvailable) {
    order.videoUrl = null;
    order.meetingUrl = null;
  }
  const result = env.DB.prepare(`SELECT e.id,e.action,
    CASE WHEN e.actor='system' THEN 'Система' WHEN e.actor='guest' THEN 'Клиент' ELSE coalesce(a.email,'Удалённый аккаунт') END AS actorName,e.created_at AS at
    FROM order_service_events e LEFT JOIN accounts a ON a.id=e.actor WHERE e.order_id=?
    ORDER BY e.created_at DESC,e.rowid DESC LIMIT ? OFFSET ?`).bind(id,pageSize+1,(page-1)*pageSize).all();
  const history = result.results as TaskHistoryEvent[];
  const handoff=order.review?.status==='waiting'&&order.review.canReview&&activeService&&!order.complete
    ?handoffStatus(id,actor,asOf):undefined;
  return { order,...(handoff?{handoff}:{}),context:{title:scope.title,email:scope.email,paidAt:scope.paidAt}, asOf, dueSoon, documentAvailable, history: history.slice(0,pageSize), page, hasMore: history.length > pageSize };
}
