// Both callers supply a single-row SELECT on a current schema (0025 or later).
// The only values leaving SQLite are category totals. Payload bytes exclude
// indexes, SQLite overhead, and external media behind a saved link.
const hour = 3_600_000, day = 24 * hour;
const chunks = '(SELECT coalesce(sum(length(c.bytes)),0) FROM order_video_chunks c WHERE c.upload_id=v.id)';
const paid = "('CONFIRMED','PARTIAL_REFUNDED','REFUNDED')";

export function retentionPreview(one, policy, now = Date.now()) {
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError('Invalid report timestamp');

  function group(key, rows, limit = null, unit = day) {
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1))
      throw new RangeError('Invalid retention period');
    // Calendar anniversaries are UTC, with Feb 29 falling on Feb 28 in a
    // non-leap year. Round once to eliminate sub-millisecond float noise.
    const expiry = unit === 'years'
      ? "round(unixepoch(stamp/1000.0,'unixepoch',period,'floor','subsec')*1000)"
      : 'stamp + period';
    const period = limit === null ? null : unit === 'years' ? limit+' years' : limit*unit;
    const counts = one(`WITH settings(at,period) AS (VALUES(?,?)), items(stamp,size) AS (${rows}),
      classified AS (
        SELECT size, CASE
          WHEN typeof(stamp)<>'integer' OR stamp<0 OR stamp>at THEN NULL
          WHEN period IS NULL THEN 0
          ELSE ${expiry}<=at END AS due
        FROM items CROSS JOIN settings)
      SELECT count(*) AS total, coalesce(sum(size),0) AS bytes,
        count(*) FILTER(WHERE due) AS due,
        coalesce(sum(size) FILTER(WHERE due),0) AS dueBytes,
        count(*) FILTER(WHERE due IS NULL) AS unknown
      FROM classified`,now,period);
    return {key,total:counts.total,bytes:counts.bytes,due:limit===null?null:counts.due,
      dueBytes:limit===null?null:counts.dueBytes,unknown:counts.unknown};
  }

  const handoffRecords = one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='handoff_reminders'")
    ? 'UNION ALL SELECT created_at,0 FROM handoff_reminders' : '';
  const reminderRecords = one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='deadline_reminders'")
    ? 'UNION ALL SELECT created_at,0 FROM deadline_reminders' : '';
  const reviewArchive = one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='review_handoffs'")
    ? `+coalesce((SELECT sum(octet_length(h.snapshot)+coalesce(octet_length(h.draft),0)+coalesce(octet_length(h.reason),0))
        FROM review_handoffs h WHERE h.order_id=p.id),0)` : '';
  const pendingFiles = one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='checkout_documents'")
    ? 'UNION ALL SELECT p.created_at,length(c.attachment) FROM checkout_documents c JOIN payment_orders p ON p.id=c.order_id WHERE c.attachment IS NOT NULL'
    : '';
  return [
    group('guests',`
      SELECT CASE WHEN (d.lock_token IS NULL OR d.lock_until<(SELECT at FROM settings))
          AND NOT EXISTS(SELECT 1 FROM payment_orders p WHERE p.document_id=d.id AND
            (p.active_document IS NOT NULL OR p.status NOT IN ('CANCELED','REJECTED','REVERSED','DEADLINE_EXPIRED','INIT_FAILED')))
        THEN CAST(round(unixepoch(d.created_at,'subsec')*1000) AS INTEGER) END,
        octet_length(d.body)
      FROM documents d WHERE d.owner LIKE 'guest:%' AND d.billing_state='unpaid'`,policy.guestHours,hour),

    // Never use creation or last edit as a substitute for an unknown payment date.
    group('contracts',`
      SELECT min(coalesce((SELECT min(e.created_at) FROM payment_events e
          WHERE e.order_id=p.id AND e.status='CONFIRMED' AND e.amount=p.amount),r.paid_at)),
        octet_length(d.body)+sum(coalesce(octet_length(r.snapshot),0)+coalesce(octet_length(w.body),0)${reviewArchive})
      FROM documents d LEFT JOIN payment_orders p
        ON p.document_id=d.id AND p.owner=d.owner AND p.status IN ${paid}
      LEFT JOIN order_reviews r ON r.order_id=p.id
      LEFT JOIN review_drafts w ON w.order_id=p.id
      WHERE d.billing_state IN ('paid','refunded') GROUP BY d.id`,policy.contractYears,'years'),

    group('issues',`
      SELECT a.confirmed_at, length(i.docx)+length(i.pdf)+octet_length(a.body)
      FROM review_issues i JOIN review_approvals a USING(order_id,number)
      UNION ALL SELECT
        (SELECT max(e.created_at) FROM order_service_events e WHERE e.order_id=p.id AND e.action='signature'),
        length(p.signature_file) FROM payment_orders p WHERE p.signature_file IS NOT NULL`,policy.contractYears,'years'),

    group('messages','SELECT created_at,octet_length(text) FROM order_messages',policy.chatYears,'years'),

    // Circles have a per-record publication time; older files and links are
    // associated only with the most recent publication for the same order.
    group('videos',`
      SELECT coalesce(v.published_at,(SELECT max(e.created_at) FROM order_service_events e
          WHERE e.order_id=v.order_id AND e.action='video' AND e.created_at>=v.created_at)),${chunks}
      FROM order_video_uploads v JOIN payment_orders p ON p.id=v.order_id
      WHERE v.published_at IS NOT NULL OR p.video_upload_id=v.id
      UNION ALL SELECT
        (SELECT max(e.created_at) FROM order_service_events e WHERE e.order_id=p.id AND e.action='video'),
        octet_length(p.video_url) FROM payment_orders p WHERE p.video_url IS NOT NULL`,policy.videoDays),

    group('attachments',`
      SELECT m.created_at,length(f.bytes) FROM order_chat_files f
      LEFT JOIN order_messages m USING(order_id,seq)`,policy.attachmentDays),

    group('orders',`
      SELECT CASE WHEN status IN ${paid} OR status IN ('CANCELED','REJECTED','REVERSED','DEADLINE_EXPIRED','INIT_FAILED')
        THEN created_at END,octet_length(package_snapshot) FROM payment_orders`,policy.orderDays),

    // Count receipts as well as pending jobs. Files referenced by delivery
    // jobs belong to their original categories and must not be counted twice.
    group('deliveries',`
      SELECT created_at,coalesce(length(attachment),0) FROM contract_mail
      ${pendingFiles}
      ${reminderRecords}
      ${handoffRecords}
      UNION ALL SELECT created_at,0 FROM review_issue_mail
      UNION ALL SELECT created_at,0 FROM order_chat_mail
      UNION ALL SELECT h.created_at,0 FROM consultation_notifications n
        JOIN consultation_changes h USING(order_id,request_id)`),

    group('uploads',`
      SELECT v.created_at,${chunks} FROM order_video_uploads v
      JOIN payment_orders p ON p.id=v.order_id
      WHERE v.published_at IS NULL AND p.video_upload_id IS NOT v.id`),
  ];
}
