import {pausedSql,serviceAccessSql} from './refund-access';

// These expressions use the payment_orders alias p. Links/readiness require an
// actual asset. Completion is a historical fact which survives asset expiry.
export const hasSignatureSql='(p.signature_file IS NOT NULL OR EXISTS (SELECT 1 FROM review_issues i WHERE i.order_id=p.id))';
export const hasVideoFileSql=`EXISTS(SELECT 1 FROM order_video_uploads u
  JOIN order_video_chunks c ON c.upload_id=u.id AND c.chunk_index=0
  WHERE u.id=p.video_upload_id AND u.order_id=p.id)`;
export const hasVideoSql=`(p.video_url IS NOT NULL OR ${hasVideoFileSql})`;

// Older imports may not have corresponding service events. Fall back to the
// existing asset or order state until an explicit fulfillment record exists.
export const reviewDeliveredSql=`(${hasSignatureSql} OR EXISTS (
  SELECT 1 FROM order_service_events e WHERE e.order_id=p.id AND e.action IN ('signature','review_confirmed','signature_recorded'))
  OR EXISTS (SELECT 1 FROM order_reviews r WHERE r.order_id=p.id AND r.state='issued'))`;
export const videoDeliveredSql=`(${hasVideoSql} OR EXISTS (
  SELECT 1 FROM order_service_events e WHERE e.order_id=p.id AND e.action IN ('video','video_recorded')))`;
export const consultationDeliveredSql=`(p.consultation_status='completed' OR EXISTS (
  SELECT 1 FROM order_service_events e WHERE e.order_id=p.id AND e.action='complete'))`;

export const needsReviewSql=`(${serviceAccessSql('review')} AND (NOT ${reviewDeliveredSql}
  OR EXISTS (SELECT 1 FROM order_reviews r WHERE r.order_id=p.id AND r.state='working')))`;
export const needsVideoSql=`(${serviceAccessSql('video')} AND NOT ${videoDeliveredSql})`;
export const needsConsultationSql=`(${serviceAccessSql('consultation')} AND NOT ${consultationDeliveredSql})`;
export const completedSql=`(p.status IN ('CONFIRMED','PARTIAL_REFUNDED') AND NOT ${pausedSql()}
  AND NOT ${needsReviewSql} AND NOT ${needsVideoSql} AND NOT ${needsConsultationSql})`;
