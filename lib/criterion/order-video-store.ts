import {chatEvent} from './chat-events';
import {requireReviewOperator} from './order-review';
import { env } from '../runtime';
import { HttpError } from './app-error';
import { isOrderOperator } from './service-orders';
import { VIDEO_CHUNK_BYTES } from './video-limits';
import type { ByteRange, VideoMime } from './order-video-format';

const ttl = 2 * 60 * 60 * 1000;
const paidVideo = "p.status IN ('CONFIRMED','PARTIAL_REFUNDED') AND json_extract(p.package_snapshot,'$.video')=1";
type Upload = {id:string; size:number; mime:VideoMime; version:number; created_at:number; revision:number; current:string|null};
type Asset = {id:string; size:number; mime:VideoMime; publishedVersion:number; orderVersion:number};

function stale() { return new HttpError(409, 'Заказ изменился. Обновите карточку и выберите файл ещё раз.'); }
function unavailable() { return new HttpError(404, 'Видеозагрузка не найдена или больше недоступна.'); }

export function startVideo(orderId: string, actor: string, version: number, size: number, mime: VideoMime) {
  const db = env.DB;
  const result = db.writeTransaction(() => {
    if (!isOrderOperator(actor)) return new HttpError(403, 'Недостаточно прав.');
    requireReviewOperator(orderId,actor);
    const order = db.prepare(`SELECT fulfillment_revision AS revision FROM payment_orders p WHERE p.id=? AND ${paidVideo}`)
      .bind(orderId).first<{revision:number}>();
    if (!order) return new HttpError(409, 'Выдача видео недоступна для этого заказа.');
    if (order.revision !== version) return stale();
    const now = Date.now();
    // Bound housekeeping work in each request; keep every currently published file.
    db.prepare(`DELETE FROM order_video_uploads WHERE id IN (
      SELECT u.id FROM order_video_uploads u JOIN payment_orders p ON p.id=u.order_id
      WHERE u.created_at<? AND p.video_upload_id IS NOT u.id ORDER BY u.created_at LIMIT 4)`).bind(now-ttl).run();
    // A restart by this operator discards only their unfinished attempt. A second operator can finish concurrently.
    db.prepare(`DELETE FROM order_video_uploads WHERE order_id=? AND (actor=? OR version<>? OR created_at<?)
      AND id IS NOT (SELECT video_upload_id FROM payment_orders WHERE id=?)`).bind(orderId,actor,version,now-ttl,orderId).run();
    const pending = db.prepare(`SELECT count(*) AS n FROM order_video_uploads u JOIN payment_orders p ON p.id=u.order_id
      WHERE p.id=? AND p.video_upload_id IS NOT u.id`).bind(orderId).first<{n:number}>();
    if (pending && pending.n >= 2) return new HttpError(409, 'Для заказа уже загружаются видео. Обновите карточку позже.');
    const uploadId = crypto.randomUUID();
    db.prepare(`INSERT INTO order_video_uploads(id,order_id,actor,version,size,mime,created_at) VALUES(?,?,?,?,?,?,?)`)
      .bind(uploadId,orderId,actor,version,size,mime,now).run();
    return uploadId;
  });
  if (result instanceof HttpError) throw result;
  return result;
}

function uploadFor(orderId: string, actor: string, uploadId: string): Upload | HttpError {
  requireReviewOperator(orderId,actor);
  const upload = env.DB.prepare(`SELECT u.id,u.size,u.mime,u.version,u.created_at,p.fulfillment_revision AS revision,p.video_upload_id AS current
    FROM order_video_uploads u JOIN payment_orders p ON p.id=u.order_id
    WHERE u.id=? AND u.order_id=? AND u.actor=? AND ${paidVideo}`)
    .bind(uploadId,orderId,actor).first<Upload>();
  if (!upload) return unavailable();
  if (upload.current === upload.id) return upload; // allow an idempotent finalization retry
  if (upload.created_at <= Date.now()-ttl) return unavailable();
  if (upload.revision !== upload.version) return stale();
  return upload;
}

export function videoPart(orderId: string, actor: string, uploadId: string, index: number) {
  const upload = uploadFor(orderId, actor, uploadId);
  if (upload instanceof HttpError) throw upload;
  const length = Math.min(VIDEO_CHUNK_BYTES, upload.size-index*VIDEO_CHUNK_BYTES);
  if (!Number.isSafeInteger(index) || index < 0 || length <= 0) throw new HttpError(400, 'Неверный номер части видео.');
  return {length, mime:upload.mime};
}

export function savePart(orderId: string, actor: string, id: string, index: number, bytes: Uint8Array) {
  const db = env.DB;
  const error = db.writeTransaction(() => {
    // The operator role, payment or active file may have changed while reading the request body.
    if (!isOrderOperator(actor)) return new HttpError(403, 'Недостаточно прав.');
    const upload = uploadFor(orderId, actor, id);
    if (upload instanceof HttpError) return upload;
    const existing = db.prepare('SELECT bytes=? AS identical FROM order_video_chunks WHERE upload_id=? AND chunk_index=?')
      .bind(bytes,id,index).first<{identical:number}>();
    if (existing) return existing.identical ? undefined : new HttpError(409, 'Эта часть уже загружена с другим содержимым. Выберите файл заново.');
    if (upload.current === id) return stale();
    db.prepare('INSERT INTO order_video_chunks(upload_id,chunk_index,bytes) VALUES(?,?,?)').bind(id,index,bytes).run();
  });
  if (error) throw error;
}

export function publishVideo(orderId: string, actor: string, id: string) {
  const db = env.DB;
  const error = db.writeTransaction(() => {
    if (!isOrderOperator(actor)) return new HttpError(403, 'Недостаточно прав.');
    const upload = uploadFor(orderId, actor, id);
    if (upload instanceof HttpError) return upload;
    if (upload.current === id) return;
    // Each index and its exact expected size was validated before the only INSERT path.
    const stored = db.prepare('SELECT count(*) AS parts, sum(length(bytes)) AS size FROM order_video_chunks WHERE upload_id=?')
      .bind(id).first<{parts:number;size:number|null}>();
    if (!stored || stored.parts !== Math.ceil(upload.size/VIDEO_CHUNK_BYTES) || stored.size !== upload.size)
      return new HttpError(409, 'Дождитесь загрузки всех частей видео.');
    const now = Date.now();
    db.prepare(`UPDATE payment_orders SET video_upload_id=?,video_url=NULL,fulfillment_revision=fulfillment_revision+1,updated_at=?
      WHERE id=?`).bind(id,now,orderId).run();
    db.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)')
      .bind(crypto.randomUUID(),orderId,actor,'video',now).run();
    chatEvent(orderId,'video',now);
    // Completed replacement and deletion of the previous data commit together.
    if (upload.current) db.prepare('DELETE FROM order_video_uploads WHERE id=? AND order_id=?').bind(upload.current,orderId).run();
  });
  if (error) throw error;
}

export function readableVideo(orderId: string, actor: string) {
  if(isOrderOperator(actor) && !env.DB.prepare('SELECT 1 FROM payment_orders WHERE id=? AND owner=?').bind(orderId,actor).first())
    requireReviewOperator(orderId,actor);
  const file = env.DB.prepare(`SELECT u.id,u.mime,u.size,u.version+1 AS publishedVersion,
    p.fulfillment_revision AS orderVersion FROM payment_orders p
    JOIN order_video_uploads u ON u.id=p.video_upload_id AND u.order_id=p.id
    WHERE p.id=? AND (p.owner=? OR ?=1) AND ${paidVideo}`)
    .bind(orderId,actor,Number(isOrderOperator(actor))).first<Asset>();
  if (!file) throw new HttpError(404, 'Видео пока недоступно.');
  return file;
}

export function videoStream(assetId: string, range: ByteRange) {
  let offset = range.start;
  const db = env.DB;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      // Read at most one chunk per pull; cancellation does not hold a SQLite cursor or a snapshot.
      const index = Math.floor(offset/VIDEO_CHUNK_BYTES);
      const part = db.prepare(`SELECT c.bytes FROM order_video_chunks c
        JOIN order_video_uploads u ON u.id=c.upload_id
        JOIN payment_orders p ON p.id=u.order_id AND p.video_upload_id=u.id
        WHERE c.upload_id=? AND c.chunk_index=? AND ${paidVideo}`)
        .bind(assetId,index).first<{bytes:Uint8Array}>();
      // Replacement can retire a file mid-transfer. End the old transfer without mixing revisions.
      if (!part) {controller.error(new Error('Video is no longer available')); return;}
      const start = offset % VIDEO_CHUNK_BYTES;
      const length = Math.min(part.bytes.length-start, range.end-offset+1);
      if (length <= 0) {controller.error(new Error('Incomplete video part')); return;}
      controller.enqueue(part.bytes.subarray(start,start+length));
      offset += length;
      if (offset > range.end) controller.close();
    },
  },{highWaterMark:0});
}
