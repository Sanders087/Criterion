import {videoAccessMs,fileExpirySql,linkExpirySql,videoExpired} from './video-access';
import {legacyVideoKey} from './legacy-video';
import {serviceAccessSql} from './refund-access';
import {transcodeCircle} from './video-transcode';
import {chatEvent} from './chat-events';
import {requireReviewOperator} from './order-review';
import { env } from '../runtime';
import { HttpError } from './app-error';
import { isOrderOperator } from './service-orders';
import { VIDEO_CHUNK_BYTES } from './video-limits';
import type { ByteRange, VideoMime } from './order-video-format';

const ttl = 2 * 60 * 60 * 1000;
const paidVideo = serviceAccessSql('video');
type Upload = {circle:number;published_at:number|null;id:string; size:number; mime:VideoMime; version:number; created_at:number; revision:number; current:string|null};
type Asset = {id:string; size:number; mime:VideoMime; publishedVersion:number; orderVersion:number};

function stale() { return new HttpError(409, 'Заказ изменился. Обновите карточку и выберите файл ещё раз.'); }
function unavailable() { return new HttpError(404, 'Видеозагрузка не найдена или больше недоступна.'); }

export function startVideo(orderId: string, actor: string, version: number, size: number, mime: VideoMime, circle=false) {
  const db = env.DB;
  const result = db.writeTransaction(() => {
    if (!isOrderOperator(actor)) return new HttpError(403, 'Недостаточно прав.');
    requireReviewOperator(orderId,actor);
    const hasReview=Boolean(db.prepare('SELECT 1 FROM order_reviews WHERE order_id=?').bind(orderId).first());
    if(circle&&!hasReview)return new HttpError(409,'Видеокружок доступен только в чате проверки.');
    if(!hasReview&&mime==='video/quicktime')return new HttpError(415,'Для этого заказа выберите MP4 или WebM.');
    const order = db.prepare(`SELECT fulfillment_revision AS revision FROM payment_orders p WHERE p.id=? AND ${paidVideo}`)
      .bind(orderId).first<{revision:number}>();
    if (!order) return new HttpError(409, 'Выдача видео недоступна для этого заказа.');
    if (order.revision !== version) return stale();
    const now = Date.now();
    // Bound housekeeping work in each request; keep every currently published file.
    db.prepare(`DELETE FROM order_video_uploads WHERE id IN (
      SELECT u.id FROM order_video_uploads u JOIN payment_orders p ON p.id=u.order_id
      WHERE u.published_at IS NULL AND u.created_at<? AND p.video_upload_id IS NOT u.id ORDER BY u.created_at LIMIT 4)`).bind(now-ttl).run();
    // A restart by this operator discards only their unfinished attempt. A second operator can finish concurrently.
    db.prepare(`DELETE FROM order_video_uploads WHERE order_id=? AND published_at IS NULL AND (actor=? OR version<>? OR created_at<?)
      AND id IS NOT (SELECT video_upload_id FROM payment_orders WHERE id=?)`).bind(orderId,actor,version,now-ttl,orderId).run();
    const pending = db.prepare(`SELECT count(*) AS n FROM order_video_uploads u JOIN payment_orders p ON p.id=u.order_id
      WHERE p.id=? AND u.published_at IS NULL AND p.video_upload_id IS NOT u.id`).bind(orderId).first<{n:number}>();
    if (pending && pending.n >= 2) return new HttpError(409, 'Для заказа уже загружаются видео. Обновите карточку позже.');
    const uploadId = crypto.randomUUID();
    db.prepare(`INSERT INTO order_video_uploads(id,order_id,actor,version,size,mime,created_at,circle) VALUES(?,?,?,?,?,?,?,?)`)
      .bind(uploadId,orderId,actor,version,size,mime,now,Number(hasReview)).run();
    return uploadId;
  });
  if (result instanceof HttpError) throw result;
  return result;
}

function uploadFor(orderId: string, actor: string, uploadId: string): Upload | HttpError {
  requireReviewOperator(orderId,actor);
  const upload = env.DB.prepare(`SELECT u.id,u.size,u.mime,u.version,u.created_at,u.circle,u.published_at,p.fulfillment_revision AS revision,p.video_upload_id AS current
    FROM order_video_uploads u JOIN payment_orders p ON p.id=u.order_id
    WHERE u.id=? AND u.order_id=? AND u.actor=? AND ${paidVideo}`)
    .bind(uploadId,orderId,actor).first<Upload>();
  if (!upload) return unavailable();
  if (upload.published_at || upload.current === upload.id) return upload; // allow an idempotent finalization retry
  if (upload.created_at <= Date.now()-ttl) return unavailable();
  if (upload.revision !== upload.version) return stale();
  return upload;
}

export function videoPart(orderId: string, actor: string, uploadId: string, index: number) {
  const upload = uploadFor(orderId, actor, uploadId);
  if (upload instanceof HttpError) throw upload;
  if(upload.published_at)throw stale();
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
    if(upload.published_at)throw stale();
    const existing = db.prepare('SELECT bytes=? AS identical FROM order_video_chunks WHERE upload_id=? AND chunk_index=?')
      .bind(bytes,id,index).first<{identical:number}>();
    if (existing) return existing.identical ? undefined : new HttpError(409, 'Эта часть уже загружена с другим содержимым. Выберите файл заново.');
    if (upload.current === id) return stale();
    db.prepare('INSERT INTO order_video_chunks(upload_id,chunk_index,bytes) VALUES(?,?,?)').bind(id,index,bytes).run();
  });
  if (error) throw error;
}

export function cancelVideo(orderId:string,actor:string,id:string){
  const db=env.DB;
  db.writeTransaction(()=>{
    if(!isOrderOperator(actor))throw new HttpError(403,'Недостаточно прав.');
    requireReviewOperator(orderId,actor);
    // A changed order revision invalidates publishing, not the owner's cancellation.
    const removed=db.prepare(`DELETE FROM order_video_uploads WHERE id=? AND order_id=? AND actor=?
      AND published_at IS NULL AND EXISTS (SELECT 1 FROM payment_orders p WHERE p.id=? AND p.video_upload_id IS NOT ?)`)
      .bind(id,orderId,actor,orderId,id).run();
    if(!removed.meta.changes)throw unavailable();
  });
}

function completeUpload(orderId:string,actor:string,id:string){
  if(!isOrderOperator(actor))throw new HttpError(403,'Недостаточно прав.');
  const upload=uploadFor(orderId,actor,id);
  if(upload instanceof HttpError)throw upload;
  if(upload.current===id||upload.published_at)return;
  // Each chunk has an immutable index and an exact size verified by the PUT endpoint.
  const stored=env.DB.prepare('SELECT count(*) AS parts,sum(length(bytes)) AS size FROM order_video_chunks WHERE upload_id=?')
    .bind(id).first<{parts:number;size:number|null}>();
  if(!stored||stored.parts!==Math.ceil(upload.size/VIDEO_CHUNK_BYTES)||stored.size!==upload.size)
    throw new HttpError(409,'Дождитесь загрузки всех частей видео.');
  return upload;
}

function *sourceParts(upload:Upload){
  for(let i=0;i<Math.ceil(upload.size/VIDEO_CHUNK_BYTES);i++){
    const chunk=env.DB.prepare(`SELECT c.bytes FROM order_video_chunks c JOIN order_video_uploads u ON c.upload_id=u.id
      WHERE u.id=? AND c.chunk_index=? AND u.published_at IS NULL`).bind(upload.id,i).first<{bytes:Uint8Array}>();
    if(!chunk)throw unavailable();
    yield chunk.bytes;
  }
}

// A concurrent retry shares preparation. Each request must pass its own final access check.
const preparing=new Map<string,ReturnType<typeof transcodeCircle>>();
export async function publishVideo(orderId:string,actor:string,id:string,reauthorize?:()=>Promise<string>,signal?:AbortSignal){
  const initial=completeUpload(orderId,actor,id);
  if(!initial)return;
  let clip:Awaited<ReturnType<typeof transcodeCircle>>|undefined;
  if(initial.circle){
    let job=preparing.get(id);
    if(!job){
      job=transcodeCircle(sourceParts(initial),initial.mime,signal).finally(()=>preparing.delete(id));
      preparing.set(id,job);
    }
    clip=await job;
    if(signal?.aborted)throw stale();
    if(reauthorize&&await reauthorize()!==actor)throw unavailable();
  }
  const db=env.DB;
  db.writeTransaction(()=>{
    const upload=completeUpload(orderId,actor,id);
    if(!upload)return;
    const now=Date.now();
    if(clip){
      db.prepare('DELETE FROM order_video_chunks WHERE upload_id=?').bind(id).run();
      for(let offset=0;offset<clip.bytes.length;offset+=VIDEO_CHUNK_BYTES){
        db.prepare('INSERT INTO order_video_chunks(upload_id,chunk_index,bytes) VALUES(?,?,?)')
          .bind(id,offset/VIDEO_CHUNK_BYTES,clip.bytes.subarray(offset,offset+VIDEO_CHUNK_BYTES)).run();
      }
      db.prepare(`UPDATE order_video_uploads SET mime='video/mp4',size=?,duration_ms=?,published_at=?,expires_at=?
        WHERE id=?`).bind(clip.bytes.length,clip.durationMs,now,now+videoAccessMs,id).run();
    }else{
      // Files for orders without a review have no chat message. They are
      // retired on replacement, unlike individually addressable circles.
      db.prepare('UPDATE order_video_uploads SET published_at=?,expires_at=? WHERE id=?')
        .bind(now,now+videoAccessMs,id).run();
    }
    db.prepare(`UPDATE payment_orders SET video_upload_id=?,video_url=NULL,fulfillment_revision=fulfillment_revision+1,updated_at=?
      WHERE id=?`).bind(id,now,orderId).run();
    db.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)')
      .bind(crypto.randomUUID(),orderId,actor,'video',now).run();
    chatEvent(orderId,'video',now,undefined,clip?id:undefined);
    // Keep earlier chat recordings addressable by their original message.
    if(upload.current)db.prepare('DELETE FROM order_video_uploads WHERE id=? AND order_id=? AND (published_at IS NULL OR circle=0)')
      .bind(upload.current,orderId).run();
  });
}

export function legacyVideoDestination(orderId:string,actor:string,key:string){
  const row=env.DB.prepare(`SELECT p.owner,p.video_url,${linkExpirySql} AS expiresAt FROM payment_orders p
    WHERE p.id=? AND p.video_upload_id IS NULL AND p.video_url IS NOT NULL AND ${paidVideo}`)
    .bind(orderId).first<{owner:string;video_url:string;expiresAt:number|null}>();
  if(!row||videoExpired(row.expiresAt)||!key||legacyVideoKey(orderId,row.video_url)!==key)throw unavailable();
  if(actor!==row.owner){
    if(!isOrderOperator(actor))throw unavailable();
    requireReviewOperator(orderId,actor);
  }
  return new URL(row.video_url).href;
}

export function readableVideo(orderId: string, actor: string, clip:string|null=null) {
  if(isOrderOperator(actor) && !env.DB.prepare('SELECT 1 FROM payment_orders WHERE id=? AND owner=?').bind(orderId,actor).first())
    requireReviewOperator(orderId,actor);
  const file = env.DB.prepare(`SELECT u.id,u.mime,u.size,u.version+1 AS publishedVersion,${fileExpirySql()} AS expiresAt,
    p.fulfillment_revision AS orderVersion FROM payment_orders p
    JOIN order_video_uploads u ON u.order_id=p.id AND ${clip===null?'u.id=p.video_upload_id':'u.id=? AND u.published_at IS NOT NULL AND u.circle=1'}
    WHERE p.id=? AND (p.owner=? OR ?=1) AND ${paidVideo}`)
    .bind(...(clip===null?[]:[clip]),orderId,actor,Number(isOrderOperator(actor))).first<Asset & {expiresAt:number|null}>();
  if (!file||videoExpired(file.expiresAt)) throw new HttpError(404, 'Видео пока недоступно.');
  return file;
}

export function videoStream(assetId: string, range: ByteRange, verify?:()=>void) {
  let offset = range.start;
  const db = env.DB;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      // Read at most one chunk per pull; cancellation does not hold a SQLite cursor or a snapshot.
      verify?.();
      const index = Math.floor(offset/VIDEO_CHUNK_BYTES);
      const part = db.prepare(`SELECT c.bytes FROM order_video_chunks c
        JOIN order_video_uploads u ON u.id=c.upload_id
        JOIN payment_orders p ON p.id=u.order_id AND (p.video_upload_id=u.id OR (u.circle=1 AND u.published_at IS NOT NULL))
        WHERE c.upload_id=? AND c.chunk_index=? AND ${paidVideo} AND coalesce(${fileExpirySql()}>?,1)`)
        .bind(assetId,index,Date.now()).first<{bytes:Uint8Array}>();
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
