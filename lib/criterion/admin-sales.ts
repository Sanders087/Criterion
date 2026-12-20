import {reviewDeliveredSql,videoDeliveredSql,needsReviewSql,needsVideoSql,needsConsultationSql} from './signature-status';
import {pausedSql,serviceAccessSql} from './refund-access';
import { env } from '../runtime';
import { HttpError, readBody } from './server';
import { sameOrigin } from './request-security';
import { BANK_RANK, withPaymentOrder } from './tbank';
import { backgroundPaymentCheck } from './payments';
import { recordAdminAction } from './admin-access';
import { claimPaymentCheck,releasePaymentCheck } from '../payment-reconciliation.mjs';
import type { OrderSnapshot } from './packages';
import { bankManagement, type BankManagement } from './admin-bank-commands';

export type StaffOrder = {
  id: string; documentId: string; owner: string; email: string | null; paymentId: string | null;
  isTest: boolean;
  packageName: string; amount: number; status: string; access: string | null; fulfillment: string;
  createdAt: number; updatedAt: number; checkedAt: number;
};
export type StaffAccount = { id: string; email: string; createdAt: number; verifiedAt: number | null };
export type StaffEvent = { kind: 'created'|'bank'|'service'|'admin'; action: string; at: number; actor: string | null; amount: number | null };
export type StaffOrderDetail = StaffOrder & {
  terms: string[]; contents: string[]; requiresSignature: boolean; hasSignature: boolean;
  requiresVideo: boolean; hasVideo: boolean; requiresConsultation: boolean;
  consultationStatus: string; consultationAt: string | null; consultationTimezone: string | null;
  events: StaffEvent[]; canReconcile: boolean; paymentManagement:BankManagement;
};
export type StaffPage<T> = { items: T[]; page: number; hasNext: boolean };

const pageSize = 25;
const statusGroups: Record<string,string> = {
  paid: "p.status IN ('CONFIRMED','PARTIAL_REFUNDED')",
  refunded: "p.status IN ('REFUNDED','PARTIAL_REFUNDED')",
  closed: "p.status IN ('INIT_FAILED','CANCELED','REJECTED','REVERSED','DEADLINE_EXPIRED')",
  attention: `p.is_test=0 AND (${pausedSql()} OR p.notification_failed_at>0 OR
    (p.status='REFUNDED' AND EXISTS(SELECT 1 FROM delivery_controls dc WHERE dc.order_id=p.id AND dc.held=1)) OR
    (p.status NOT IN ('REFUNDED','INIT_FAILED','CANCELED','REJECTED','REVERSED','DEADLINE_EXPIRED') AND (
      EXISTS(SELECT 1 FROM delivery_controls dc WHERE dc.order_id=p.id AND dc.held=1) OR
      EXISTS(SELECT 1 FROM contract_mail m WHERE m.order_id=p.id AND (m.state='failed' OR (m.state='pending' AND m.last_error='MAIL_OUTCOME_UNKNOWN'))) OR
      EXISTS(SELECT 1 FROM review_issue_mail i WHERE i.order_id=p.id AND (i.state='failed' OR (i.state='pending' AND i.last_error='MAIL_OUTCOME_UNKNOWN'))
        AND i.number=(SELECT max(number) FROM review_issues WHERE order_id=p.id)))) OR
    EXISTS (SELECT 1 FROM admin_bank_commands c WHERE c.order_id=p.id AND c.outcome='pending') OR
    (p.status IN ('CONFIRMED','PARTIAL_REFUNDED') AND d.billing_state NOT IN ('paid','legacy')) OR
    (p.active_document IS NOT NULL AND p.status_rank<20 AND p.status<>'INIT_FAILED' AND p.updated_at<=?))`,
};
const fields = `p.id,p.document_id AS documentId,p.owner,a.email,p.payment_id AS paymentId,p.is_test AS isTest,
  json_extract(p.package_snapshot,'$.name') AS packageName,p.amount,p.status,
  CASE WHEN ${pausedSql()} THEN 'refund_pending'
    WHEN p.status='REFUNDED' OR (p.status='PARTIAL_REFUNDED' AND NOT ${serviceAccessSql('contract')}) THEN 'refunded'
    ELSE d.billing_state END AS access,
  p.created_at AS createdAt,p.updated_at AS updatedAt,p.checked_at AS checkedAt,
  CASE WHEN p.status='REFUNDED' THEN 'refunded' WHEN p.status NOT IN ('CONFIRMED','PARTIAL_REFUNDED') THEN 'unpaid'
    WHEN ${pausedSql()} THEN 'refund_pending'
    WHEN d.id IS NOT NULL AND d.billing_state NOT IN ('paid','legacy') THEN 'check_access'
    WHEN ${needsReviewSql} THEN 'signature'
    WHEN ${needsVideoSql} THEN 'video'
    WHEN ${needsConsultationSql} THEN p.consultation_status
    ELSE 'complete' END AS fulfillment`;
const joins = 'FROM payment_orders p LEFT JOIN accounts a ON a.id=p.owner LEFT JOIN documents d ON d.id=p.document_id AND d.owner=p.owner';

export async function staffListParams(request: Request) {
  const params=new URL(request.url).searchParams;
  if (params.has('q')) throw new HttpError(400,'Передайте поисковый запрос через форму.');
  if (request.method==='POST') {
    if (!sameOrigin(request)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
    const body=await readBody(request);
    if (!body || typeof body!=='object' || !('query' in body) || typeof body.query!=='string' || Object.keys(body).length!==1)
      throw new HttpError(400,'Некорректный поисковый запрос.');
    params.set('q',body.query);
  }
  return params;
}

function listParams(params: URLSearchParams) {
  const page = params.get('page') ?? '1';
  const query = (params.get('q') ?? '').trim();
  if (!/^[1-9]\d{0,5}$/.test(page) || query.length > 200) throw new HttpError(400,'Проверьте параметры поиска.');
  return {page:Number(page),query};
}
function pageOf<T>(rows: T[],page:number): StaffPage<T> {
  return {items:rows.slice(0,pageSize),page,hasNext:rows.length>pageSize};
}
export function staffOrders(params: URLSearchParams): StaffPage<StaffOrder> {
  const {page,query} = listParams(params);
  const conditions:string[] = [];
  const values:(string|number)[] = [];
  const owner = params.get('owner'), status=params.get('status');
  const mode=params.get('mode');
  if(mode!==null){
    if(mode!=='bank'&&mode!=='test')throw new HttpError(400,'Неизвестный вид заказа.');
    conditions.push('p.is_test=?');values.push(mode==='test'?1:0);
  }
  if (owner !== null) {
    if (!owner || owner.length > 160) throw new HttpError(400,'Некорректный аккаунт.');
    conditions.push('p.owner=?'); values.push(owner);
  }
  if (query) {
    conditions.push('(p.id=? OR p.payment_id=? OR p.document_id=? OR instr(lower(a.email),lower(?))>0)');
    values.push(query,query,query,query);
  }
  if (status) {
    if (Object.hasOwn(statusGroups,status)) {
      conditions.push(statusGroups[status]);
      if(status==='attention') values.push(Date.now()-120_000);
    } else {
      if (!Object.hasOwn(BANK_RANK,status) && !['INITIALIZING','INIT_OUTCOME_UNKNOWN','INIT_FAILED'].includes(status))
        throw new HttpError(400,'Неизвестный статус.');
      conditions.push('p.status=?'); values.push(status);
    }
  }
  const where=conditions.length?' WHERE '+conditions.join(' AND '):'';
  const rows=env.DB.prepare(`SELECT ${fields} ${joins}${where} ORDER BY p.created_at DESC,p.rowid DESC LIMIT ? OFFSET ?`)
    .bind(...values,pageSize+1,(page-1)*pageSize).all().results;
  return pageOf((rows as StaffOrder[]).map(row=>({...row,isTest:Boolean(row.isTest)})),page);
}
export function staffAccounts(params: URLSearchParams): StaffPage<StaffAccount> {
  const {page,query}=listParams(params);
  const where=query?'WHERE id=? OR instr(lower(email),lower(?))>0':'';
  const values=query?[query,query]:[];
  const rows=env.DB.prepare(`SELECT id,email,created_at AS createdAt,email_verified_at AS verifiedAt FROM accounts
    ${where} ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?`).bind(...values,pageSize+1,(page-1)*pageSize).all().results;
  return pageOf(rows as StaffAccount[],page);
}
// The manual action shares the SQLite lease and the non-cancelling reconciliation path with the worker.
export async function staffPaymentCheck(id:string, actor:string) {
  const db=env.DB;
  const now=Date.now();
  const outcome=db.writeTransaction(() => {
    const row=db.prepare('SELECT operation_id,status,created_at,active_document,notification_failed_at,is_test FROM payment_orders WHERE id=?')
      .bind(id).first<{operation_id:string;status:string;created_at:number;active_document:string|null;notification_failed_at:number;is_test:number}>();
    if (!row) return 'missing';
    if (row.is_test) return 'test';
    const awaitingCommand=db.prepare("SELECT 1 FROM admin_bank_commands WHERE order_id=? AND outcome='pending'").bind(id).first();
    if (!row.active_document && !row.notification_failed_at && !awaitingCommand && !['CONFIRMED','PARTIAL_REFUNDED'].includes(row.status)) return 'closed';
    if (['INITIALIZING','INIT_OUTCOME_UNKNOWN'].includes(row.status) && row.created_at>now-30000) return 'busy';
    const recent=db.prepare("SELECT count(*) AS n FROM admin_events WHERE actor=? AND action='payment.reconcile_requested' AND created_at>=?")
      .bind(actor,now-60000).first<{n:number}>();
    if ((recent?.n ?? 0)>=12 || !claimPaymentCheck(db,id,now)) return 'busy';
    recordAdminAction(actor,'payment.reconcile_requested',id);
    return {operationId:row.operation_id};
  });
  if (outcome==='missing') throw new HttpError(404,'Заказ не найден.');
  if (outcome==='test') throw new HttpError(409,'Тестовый заказ обрабатывается в Criterion без сверки с банком.');
  if (outcome==='closed') throw new HttpError(409,'Проверка закрытого платежа недоступна.');
  if (outcome==='busy') throw new HttpError(429,'Проверка уже выполняется или недавно выполнялась. Повторите позже.');
  try {
    await withPaymentOrder(outcome.operationId,()=>backgroundPaymentCheck(id,now));
    recordAdminAction(actor,'payment.reconcile_checked',id);
  } catch (error) {
    recordAdminAction(actor,'payment.reconcile_failed',id);
    throw error;
  } finally { releasePaymentCheck(db,id,now); }
}
export function staffOrder(id:string,allowManagement=false): StaffOrderDetail {
  const row=env.DB.prepare(`SELECT ${fields},p.package_snapshot AS snapshot,
    ${reviewDeliveredSql} AS hasSignature,${videoDeliveredSql} AS hasVideo,
    p.consultation_status AS consultationStatus,
    CASE WHEN ${serviceAccessSql('consultation')} THEN p.consultation_at END AS consultationAt,
    CASE WHEN ${serviceAccessSql('consultation')} THEN p.consultation_timezone END AS consultationTimezone,
    p.active_document AS activeDocument,p.notification_failed_at AS failedAt ${joins} WHERE p.id=?`).bind(id)
    .first<StaffOrder & {snapshot:string;hasSignature:number;hasVideo:number;consultationStatus:string;consultationAt:string|null;consultationTimezone:string|null;activeDocument:string|null;failedAt:number}>();
  if(!row) throw new HttpError(404,'Заказ не найден.');
  const {snapshot,activeDocument,failedAt,hasSignature,hasVideo,...summary}=row;
  const purchased=JSON.parse(snapshot) as OrderSnapshot;
  const events=env.DB.prepare(`SELECT kind,action,at,actor,amount FROM (
    SELECT 'bank' AS kind,status AS action,created_at AS at,NULL AS actor,amount FROM payment_events WHERE order_id=?
    UNION ALL SELECT 'service',s.action,s.created_at,coalesce(a.email,s.actor),NULL FROM order_service_events s
      LEFT JOIN accounts a ON a.id=s.actor WHERE s.order_id=?
    UNION ALL SELECT 'admin',e.action,e.created_at,coalesce(a.email,e.actor),NULL FROM admin_events e
      LEFT JOIN accounts a ON a.id=e.actor WHERE e.target=? AND e.action IN ('payment.reconcile_requested','payment.reconcile_checked','payment.reconcile_failed','payment.close_or_refund_requested','payment.refund_requested','payment.command_unconfirmed','payment.command_completed','payment.command_declined','test_order.created','test_order.confirmed','test_order.canceled')
    ) ORDER BY at DESC,kind,action LIMIT 100`).bind(id,id,id).all().results as StaffEvent[];
  if(!row.isTest)events.push({kind:'created',action:'created',at:row.createdAt,actor:null,amount:null});
  const paymentManagement=bankManagement(id,allowManagement);
  return {...summary,isTest:Boolean(row.isTest),terms:purchased.terms,contents:purchased.contents,requiresSignature:purchased.signature,hasSignature:Boolean(hasSignature),
    requiresVideo:purchased.video,hasVideo:Boolean(hasVideo),requiresConsultation:purchased.consultationMinutes>0,
    paymentManagement,
    canReconcile:!row.isTest&&Boolean(paymentManagement.pending||activeDocument||failedAt||['CONFIRMED','PARTIAL_REFUNDED'].includes(row.status)),events};
}
