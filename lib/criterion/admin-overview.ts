import {hasSignatureSql} from './signature-status';
import { env } from '../runtime';

export function salesOverview(days: number) {
  const cutoff=Date.now()-days*86400000;
  const docs=env.DB.prepare(
    "SELECT count(*) AS created, count(CASE WHEN stage IN ('review','final') OR selected_package IS NOT NULL THEN 1 END) AS drafted, "+
    "count(selected_package) AS selected, count(CASE WHEN billing_state='paid' THEN 1 END) AS paid FROM documents WHERE is_test=0 AND created_at>=?"
  ).bind(new Date(cutoff).toISOString()).first<{created:number;drafted:number;selected:number;paid:number}>()!;
  const packages=env.DB.prepare(
    "SELECT json_extract(package_snapshot,'$.id') AS id,count(*) AS orders,"+
    "sum(CASE WHEN status IN ('CONFIRMED','PARTIAL_REFUNDED') THEN 1 ELSE 0 END) AS paid,"+
    "sum(CASE WHEN status='REFUNDED' THEN 1 ELSE 0 END) AS refunded FROM payment_orders WHERE is_test=0 AND created_at>=? GROUP BY 1"
  ).bind(cutoff).all().results as {id:string;orders:number;paid:number;refunded:number}[];
  const result=env.DB.prepare(
    "SELECT count(*) AS completed,avg((done_at-paid_at)/3600000.0) AS hours FROM ("+
    "SELECT (SELECT min(e.created_at) FROM payment_events e WHERE e.order_id=p.id AND e.status='CONFIRMED') AS paid_at,"+
    "(SELECT max(e.created_at) FROM order_service_events e WHERE e.order_id=p.id) AS done_at FROM payment_orders p "+
    "WHERE p.is_test=0 AND p.created_at>=? AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED') AND " + hasSignatureSql + " AND NOT EXISTS (SELECT 1 FROM order_reviews r WHERE r.order_id=p.id AND r.state='working') "+
    "AND ((json_extract(p.package_snapshot,'$.video')=1 AND (p.video_upload_id IS NOT NULL OR p.video_url IS NOT NULL)) OR "+
    "(json_extract(p.package_snapshot,'$.consultationMinutes')>0 AND p.consultation_status='completed'))) "+
    "WHERE paid_at IS NOT NULL AND done_at>=paid_at"
  ).bind(cutoff).first<{completed:number;hours:number|null}>()!;
  return {docs,packages,fulfillment:result};
}
export function activityPage(page:number) {
  return env.DB.prepare(
    "SELECT actor,action,target,reasonCode,created_at AS createdAt FROM ("+
    "SELECT actor,action,target,reason_code AS reasonCode,created_at,id FROM admin_events UNION ALL "+
    "SELECT actor,'fulfillment.'||action AS action,order_id AS target,NULL AS reasonCode,created_at,id FROM order_service_events"+
    ") ORDER BY created_at DESC,id DESC LIMIT 26 OFFSET ?"
  ).bind((page-1)*25).all().results as {actor:string;action:string;target:string;reasonCode:string|null;createdAt:number}[];
}
