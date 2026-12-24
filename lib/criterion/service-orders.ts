import {currentExpirySql,videoExpired} from './video-access';
import {isVideoLink} from './video-limits';
import {legacyVideoPath} from './legacy-video';
import {calendarHash,googleMode} from './calendar-client';
import type {CalendarStatus} from './packages';
import {calendarEnabled,checkLegacyChange} from './schedule-store';
import type {ServiceDeadline} from './deadlines';
import {needsReviewSql,needsVideoSql,needsConsultationSql,hasSignatureSql,hasVideoFileSql} from './signature-status';
import {orderAccess,pausedSql,serviceAccessSql} from './refund-access';
import {chatEvent,unreadSql} from './chat-events';
import {getReview,requireReviewOperator,reviewColumns,summary,type ReviewFields} from './order-review';
import { env } from '../runtime';
import type { Contract } from './domain';
import { packageById, packageContents, type PackageAvailability, type PackageId, type OrderSnapshot, type ServiceOrder, type ServiceOrderSummary } from './packages';
import { HttpError } from './server';
import { activeReviewer, adminRoles } from './admin-access';
import { salesConfiguration } from './admin-settings';

export function isOrderOperator(accountId: string) { return adminRoles(accountId).operator; }
export function packageAvailability(): PackageAvailability { return salesConfiguration().availability; }

export function quotedPackage(id: PackageId, offerKey?: string): OrderSnapshot | HttpError {
  const p = packageById(id);
  if (!p) return new HttpError(400, 'Выберите пакет.');
  const availability = packageAvailability()[id];
  if (!availability.available) return new HttpError(409, 'Пакет пока недоступен. Выберите «Договор».');
  if ((offerKey || id !== 'contract') && availability.offerKey !== offerKey) {
    return new HttpError(409, 'Условия пакета изменились. Обновите страницу, проверьте условия и подтвердите выбор ещё раз.');
  }
  return { id: p.id, name: p.name, amount: p.amount, signature: p.signature, video: p.video, consultationMinutes: p.consultationMinutes,
    contents: packageContents(p), terms: availability.terms };
}

type Fulfillment = ReviewFields & {
  calendar_state:CalendarStatus['sync']|null;calendar_meet:CalendarStatus['meet']|null;calendar_hash:string|null;
  is_test:number;
  status: string; amount: number; package_snapshot: string; has_signature: number;
  has_video_file:number; video_url:string|null;video_upload_id:string|null;video_expires_at:number|null; consultation_status:string; needs_review:number; needs_video:number; needs_consultation:number;
  consultation_at:string|null;booking_method:ServiceOrder['bookingMethod']|null;
  access_contract:number; access_review:number; access_video:number; access_consultation:number; access_pending:number;
};
type OrderRow = Fulfillment & {
  issue_number:number|null; video_message_seq:number|null;
  id: string; document_id: string; owner: string;
  consultation_timezone: string | null; meeting_url: string | null; fulfillment_revision: number;
};
const fulfillmentColumns = `${reviewColumns},p.status,p.amount,p.is_test,p.package_snapshot,${hasSignatureSql} AS has_signature,
  ${hasVideoFileSql} AS has_video_file,p.video_url,p.video_upload_id,${currentExpirySql} AS video_expires_at,p.consultation_status,
  ${serviceAccessSql('contract')} AS access_contract,${serviceAccessSql('review')} AS access_review,
  ${serviceAccessSql('video')} AS access_video,${serviceAccessSql('consultation')} AS access_consultation,
  ${pausedSql()} AS access_pending,${needsReviewSql} AS needs_review,${needsVideoSql} AS needs_video,
  ${needsConsultationSql} AS needs_consultation,p.consultation_at,
  (SELECT state FROM calendar_jobs WHERE order_id=p.id AND state<>'closed') AS calendar_state,
  (SELECT meet FROM calendar_jobs WHERE order_id=p.id AND state<>'closed') AS calendar_meet,
  (SELECT calendar_hash FROM calendar_jobs WHERE order_id=p.id AND state<>'closed') AS calendar_hash,
  (SELECT method FROM consultation_bookings WHERE order_id=p.id AND released_at IS NULL) AS booking_method`;
const orderColumns = `${fulfillmentColumns},p.id,p.document_id,p.owner,
  p.consultation_timezone,p.meeting_url,p.fulfillment_revision,
  (SELECT m.seq FROM order_messages m JOIN order_video_uploads u ON u.id=m.video_id AND u.order_id=m.order_id
    WHERE m.order_id=p.id AND m.kind='video' AND m.video_id=p.video_upload_id
    AND u.circle=1 AND u.published_at IS NOT NULL AND u.duration_ms>0 ORDER BY m.seq DESC LIMIT 1) AS video_message_seq,
  (SELECT max(i.number) FROM review_issues i WHERE i.order_id=p.id) AS issue_number`;
const operatorOrders = "p.status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED') AND json_extract(p.package_snapshot,'$.signature')=1";

function fulfillment(row: Fulfillment) {
  const snapshot = JSON.parse(row.package_snapshot) as OrderSnapshot;
  const paid = row.status === 'CONFIRMED' || row.status === 'PARTIAL_REFUNDED';
  const access={contract:Boolean(row.access_contract),review:Boolean(row.access_review),video:Boolean(row.access_video),
    consultation:Boolean(row.access_consultation),pending:Boolean(row.access_pending)};
  const complete=paid&&!access.pending&&!row.needs_review&&!row.needs_video&&!row.needs_consultation;
  const deadlines:ServiceDeadline[]=[];
  if(row.due_at!=null && paid && !access.pending){
    if(access.review)deadlines.push({service:'review',dueAt:row.due_at,done:!row.needs_review});
    if(access.video)deadlines.push({service:'video',dueAt:row.due_at,done:!row.needs_video});
    if(access.consultation)deadlines.push({service:'consultation',dueAt:row.due_at,done:!row.needs_consultation});
  }
  return { paid, access, complete, ...(deadlines.length?{deadlines}:{}), snapshot: { ...snapshot, amount: row.amount } };
}

function calendarStatus(row:Fulfillment,enabled:boolean):CalendarStatus|undefined{
  if(!row.calendar_state)return enabled&&googleMode()?{sync:row.booking_method?'conflict':'idle',meet:'none'}:undefined;
  return {sync:row.calendar_hash===calendarHash()?row.calendar_state:'conflict',meet:row.calendar_meet??'none'};
}

function selfBooking(row:Fulfillment,pack:OrderSnapshot){
  return row.review_state&&row.review_state!=='waiting'&&pack.id==='consultation'&&pack.consultationMinutes===60
    && (row.booking_method || ['pending','cancelled'].includes(row.consultation_status))
    && calendarEnabled() && (!googleMode()||!row.is_test) && activeReviewer(row.reviewer_id);
}

// Entitlement, historical completion and the current recording's time window
// are independent. An expired file does not create another unpaid task.
function videoWindow(row:Fulfillment,allowed:boolean){
  if(!allowed||(!row.has_video_file&&(!row.video_url||row.video_upload_id||!isVideoLink(row.video_url))))return;
  return {videoExpiresAt:row.video_expires_at,videoExpired:videoExpired(row.video_expires_at)};
}

export function presentOrder(row: OrderRow, actor?:string): ServiceOrder {
  const result = fulfillment(row);
  const review = summary(row,actor,result.access);
  const canAccess = result.paid && (!review || actor===row.owner || review.canReview===true);
  const canReview=canAccess&&result.access.review;
  const video=videoWindow(row,canAccess&&result.access.video);
  const canVideo=video&&!video.videoExpired;
  const canMeet=canAccess&&result.access.consultation;
  const bookingEnabled=canMeet && selfBooking(row,result.snapshot);
  const google=canMeet?calendarStatus(row,!!bookingEnabled):undefined;
  return { ...result, ...video, google, review, id: row.id,
    ...(bookingEnabled?{bookingEnabled:true,...(row.booking_method?{bookingMethod:row.booking_method,
      bookingPending:['pending','cancelled'].includes(row.consultation_status)}:{})}:{}), documentId: row.document_id, ...(row.is_test ? {isTest:true} : {}), paymentStatus: row.status,
    ...(canReview && row.issue_number?{issueNumber:row.issue_number}:{}),
    signatureReady: Boolean(canReview && row.has_signature), videoFileReady: Boolean(canVideo && row.has_video_file),
    ...(canVideo && review && review.status!=='waiting' && row.video_message_seq && video.videoExpiresAt!=null
      ?{videoMessageSeq:row.video_message_seq}:{}),
    videoUrl: canVideo && !row.video_upload_id ? legacyVideoPath(row.id,row.video_url) : null,
    consultationAt: canMeet ? row.consultation_at : null, timezone: canMeet ? row.consultation_timezone : null,
    meetingUrl: canMeet && (!google||(google.sync==='synced'&&google.meet==='ready'&&row.booking_method==='meet'))
      && ['scheduled','completed'].includes(row.consultation_status) ? row.meeting_url : null,
    consultationStatus: !result.paid?'unpaid':result.snapshot.consultationMinutes&&!result.access.consultation?'revoked':row.consultation_status,
    version: row.fulfillment_revision };
}

export async function attachOrder(doc: Contract, owner: string): Promise<Contract> {
  const order = await latestServiceOrder(doc.id, owner);
  const selected = packageById(doc.selectedPackage);
  if (!order || (selected && selected.id !== order.snapshot.id && !order.paid && order.paymentStatus!=='REFUNDED')) {
    return { ...doc, order: undefined, billing: doc.billing && { ...doc.billing, price: selected?.amount ?? doc.billing.price } };
  }
  return { ...doc, order, billing: doc.billing && { ...doc.billing, price: order.snapshot.amount } };
}

export async function latestServiceOrder(documentId: string, owner: string) {
  const row = env.DB.prepare(`SELECT ${orderColumns} FROM payment_orders p LEFT JOIN order_reviews r ON r.order_id=p.id WHERE p.document_id=? AND p.owner=?
    ORDER BY p.created_at DESC,p.rowid DESC LIMIT 1`).bind(documentId, owner).first<OrderRow>();
  return row ? presentOrder(row,owner) : undefined;
}

export async function latestServiceOrderSummaries(documentIds: string[], owner: string) {
  const orders = new Map<string, ServiceOrderSummary>();
  if (!documentIds.length) return orders;
  const rows = env.DB.prepare(`SELECT p.document_id,${unreadSql('customer')} AS unread,${fulfillmentColumns} FROM json_each(?) ids JOIN payment_orders p
    ON p.rowid=(SELECT o.rowid FROM payment_orders o WHERE o.document_id=ids.value AND o.owner=?
                ORDER BY o.created_at DESC,o.rowid DESC LIMIT 1) LEFT JOIN order_reviews r ON r.order_id=p.id`).bind(JSON.stringify(documentIds), owner).all();
  for (const row of rows.results as (Fulfillment & { document_id: string; unread:number })[]) {
    const { paid, complete, snapshot, access, deadlines } = fulfillment(row);
    const bookingEnabled=access.consultation&&selfBooking(row,snapshot);
    const video=videoWindow(row,access.video);
    orders.set(row.document_id, {
      google:access.consultation?calendarStatus(row,!!bookingEnabled):undefined,
      ...(row.is_test ? {isTest:true} : {}),
      ...(deadlines?{deadlines}:{}),
      ...(access.consultation&&row.review_state?{consultationAt:row.consultation_at}:{}),
      ...(bookingEnabled?{bookingEnabled:true,bookingPending:!!row.booking_method&&['pending','cancelled'].includes(row.consultation_status)}:{}),
      paid, complete, access, paymentStatus:row.status, review:summary(row), ...(row.version_number?{unread:row.unread}:{}), snapshot:{name:snapshot.name,amount:snapshot.amount},
      ...video,videoReady:!!video&&!video.videoExpired,
      signatureReady:access.review && Boolean(row.has_signature),
      consultationStatus:access.consultation ? row.consultation_status : null,
    });
  }
  return orders;
}

export function getServiceOrder(id: string, userId: string, operator = false) {
  const row = env.DB.prepare(`SELECT ${orderColumns} FROM payment_orders p LEFT JOIN order_reviews r ON r.order_id=p.id WHERE p.id=? AND
    (p.owner=? OR (?=1 AND ${operatorOrders}))`).bind(id, userId, Number(operator)).first<OrderRow>();
  if (!row) throw new HttpError(404, 'Заказ не найден.');
  return row;
}

export function listOperatorOrders(actor:string) {
  const rows = env.DB.prepare(`SELECT ${orderColumns},d.title,a.email FROM payment_orders p
    LEFT JOIN order_reviews r ON r.order_id=p.id LEFT JOIN documents d ON d.id=p.document_id AND d.owner=p.owner LEFT JOIN accounts a ON a.id=p.owner
    WHERE ${operatorOrders} ORDER BY p.created_at DESC,p.rowid DESC`).all();
  return (rows.results as (OrderRow & { email: string | null; title: string | null })[])
    .map(row => ({ ...presentOrder(row,actor), email: row.email || '', title: row.title || 'Удалённый договор' }));
}

export function signedDocument(id: string, owner: string, operator: boolean) {
  if(operator && !env.DB.prepare('SELECT 1 FROM payment_orders WHERE id=? AND owner=?').bind(id,owner).first())requireReviewOperator(id,owner);
  const row = env.DB.prepare(`SELECT coalesce((SELECT i.pdf FROM review_issues i WHERE i.order_id=p.id ORDER BY i.number DESC LIMIT 1),p.signature_file) AS signature_file FROM payment_orders p
    WHERE p.id=? AND (p.owner=? OR ?=1) AND ${serviceAccessSql('review')}
    AND ${hasSignatureSql}`)
    .bind(id, owner, Number(operator)).first<{signature_file: Uint8Array}>();
  if (!row?.signature_file) throw new HttpError(404, 'Подписанный документ пока недоступен.');
  return row.signature_file;
}

export function operatorDocument(id: string,actor:string) {
  if(env.DB.prepare('SELECT 1 FROM order_reviews WHERE order_id=?').bind(id).first()){
    const frozen=getReview(id,actor).snapshot;
    if(!frozen)throw new HttpError(404,'Документ ещё не передан.');
    requireReviewOperator(id,actor);
    return {...frozen,facts:{}};
  }
  const row = env.DB.prepare(`SELECT d.body FROM payment_orders p JOIN documents d ON d.id=p.document_id AND d.owner=p.owner
    WHERE p.id=? AND json_extract(p.package_snapshot,'$.signature')=1
      AND (p.owner<>? OR (${serviceAccessSql('contract')} AND ${serviceAccessSql('review')}))
      AND (${serviceAccessSql('review')} OR ${serviceAccessSql('video')} OR ${serviceAccessSql('consultation')})`)
    .bind(id,actor).first<{body:string}>();
  if (!row) throw new HttpError(404, 'Документ не найден.');
  return JSON.parse(row.body) as Contract;
}

type ServiceChange =
  | { action: 'offer'; at: string; timezone: string; url: string }
  | { action: 'accept' | 'complete' }
  | { action: 'signature'; bytes: Uint8Array };

export function updateServiceOrder(id: string, version: number, actor: string, change: ServiceChange) {
  let assignment: string;
  let args: unknown[] = [];
  switch (change.action) {
    case 'offer': assignment = "consultation_at=?,consultation_timezone=?,meeting_url=?,consultation_status='offered'";
      args = [change.at, change.timezone, change.url]; break;
    case 'accept': assignment = "consultation_status='scheduled'"; break;
    case 'complete': assignment = "consultation_status='completed'"; break;
    case 'signature': assignment = 'signature_file=?'; args = [change.bytes]; break;
  }
  const db = env.DB;
  const changed = db.writeTransaction(() => {
    if (change.action === 'accept') {
      const owner=db.prepare(`SELECT 1 FROM payment_orders p JOIN accounts a ON a.id=p.owner
        WHERE p.id=? AND p.owner=? AND a.status='active'`).bind(id,actor).first();
      if (!owner) return new HttpError(403,'Подтвердить время может только заказчик.');
    } else if (!isOrderOperator(actor)) {
      return new HttpError(403,'Недостаточно прав для выполнения заказа.');
    }
    const service=change.action==='signature'?'review':'consultation';
    if(!orderAccess(id)[service])throw new HttpError(409,'Эта услуга недоступна для заказа.');
    if(change.action==='signature' && db.prepare('SELECT 1 FROM order_reviews WHERE order_id=?').bind(id).first())
      throw new HttpError(409,'Подтвердите выдачу через редактор договора.');
    if(change.action!=='accept')requireReviewOperator(id,actor);
    if(change.action==='offer'||change.action==='accept')checkLegacyChange(id,change.action==='offer'?change.at:undefined);
    if(change.action==='complete'&&db.prepare("SELECT 1 FROM calendar_jobs WHERE order_id=? AND state<>'closed' AND (state<>'synced' OR calendar_hash IS NOT ?)")
        .bind(id,calendarHash()).first())throw new HttpError(409,'Дождитесь сверки с календарём.');
    const now = Date.now();
    const update = db.prepare(`UPDATE payment_orders SET ${assignment},fulfillment_revision=fulfillment_revision+1,updated_at=?
      WHERE id=? AND fulfillment_revision=? AND ${serviceAccessSql(service,'payment_orders')}`).bind(...args, now, id, version).run();
    if (update.meta.changes) db.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)')
      .bind(crypto.randomUUID(), id, actor, change.action, now).run();
    if(update.meta.changes&&change.action==='complete'){
      db.prepare("UPDATE consultation_bookings SET status='completed',updated_at=? WHERE order_id=? AND status='scheduled'")
        .bind(now,id).run();
    }
    if(update.meta.changes)chatEvent(id,change.action,now);
    return update.meta.changes;
  });
  if (changed instanceof HttpError) throw changed;
  if (!changed) throw new HttpError(409, 'Заказ изменился. Обновите страницу.');
}
