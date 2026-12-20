// Access lasts exactly 90 days from publication. It is independent of the
// retention report, the order deadline and the fact of fulfillment.
export const videoAccessMs=90*86_400_000;

// Pre-circle imports can have no publication timestamp at all. An actual
// 'video' event is evidence, while 'video_recorded' is migration bookkeeping.
// Never infer publication from payment, upload start or the latest order edit.
export const linkExpirySql=`(SELECT max(e.created_at)+${videoAccessMs} FROM order_service_events e
  WHERE e.order_id=p.id AND e.action='video')`;

export function fileExpirySql(alias:'u'|'v'='u'){
  return `coalesce(${alias}.expires_at,${alias}.published_at+${videoAccessMs},
    CASE WHEN ${alias}.circle=0 THEN
      (SELECT max(e.created_at)+${videoAccessMs} FROM order_service_events e
        WHERE e.order_id=${alias}.order_id AND e.action='video' AND e.created_at>=${alias}.created_at)
    END)`;
}

export const currentExpirySql=`CASE WHEN p.video_upload_id IS NOT NULL THEN
  (SELECT ${fileExpirySql()} FROM order_video_uploads u WHERE u.id=p.video_upload_id AND u.order_id=p.id)
  WHEN p.video_url IS NOT NULL THEN ${linkExpirySql} END`;

export function videoExpired(expiresAt:number|null,now=Date.now()){
  return expiresAt!==null && (!Number.isSafeInteger(expiresAt)||now>=expiresAt);
}
