import {env} from '../runtime';
import {chatEvent} from './chat-events';
import {ruleVersion,services,type Service} from './refund-access';

export function includedServices(snapshot:string){
  const pack=JSON.parse(snapshot);
  return services.filter(s=>s==='contract'||(s==='review'&&pack.signature===true)
    ||(s==='video'&&pack.video===true)||(s==='consultation'&&pack.consultationMinutes>0));
}

// Each write runs in the caller's transaction. Keep records for audit, including
// the original booking and cancelled local event. Never infer a service from money.
export function withdrawServices(id:string,revoked:Service[],now:number){
  const db=env.DB;
  if(revoked.includes('contract'))
    db.prepare(`UPDATE contract_mail SET state='cancelled',attachment=NULL,updated_at=?
      WHERE order_id=? AND state IN ('pending','sending','failed')`).bind(now,id).run();
  if(revoked.includes('review')){
    db.prepare(`UPDATE review_issue_mail SET state='cancelled',updated_at=?
      WHERE order_id=? AND state IN ('pending','sending','failed')`).bind(now,id).run();
    db.prepare('UPDATE review_previews SET expires_at=0 WHERE order_id=?').bind(id).run();
  }
  if(revoked.includes('consultation')){
    db.prepare(`UPDATE consultation_notifications SET state='cancelled',updated_at=?
      WHERE order_id=? AND state IN ('pending','sending')`).bind(now,id).run();
    db.prepare(`UPDATE calendar_mock_events SET cancelled_at=? WHERE cancelled_at IS NULL
      AND id IN (SELECT event_id FROM consultation_bookings WHERE order_id=? AND start_at>? AND status<>'completed')`)
      .bind(now,id,now).run();
    db.prepare(`UPDATE consultation_bookings SET released_at=?,updated_at=?
      WHERE order_id=? AND released_at IS NULL AND start_at>? AND status<>'completed'`).bind(now,now,id,now).run();
    db.prepare(`UPDATE payment_orders SET consultation_status='revoked' WHERE id=? AND consultation_status<>'completed'
      AND json_extract(package_snapshot,'$.consultationMinutes')>0`).bind(id).run();
  }
}

// Called once per verified transition or new partial event, never on a delivery retry.
export function recordRefund(id:string,full:boolean,now:number){
  const db=env.DB;
  const order=db.prepare('SELECT package_snapshot FROM payment_orders WHERE id=?').bind(id).first<{package_snapshot:string}>()!;
  const revoked=full?includedServices(order.package_snapshot):[];
  db.prepare(`INSERT INTO refund_access(order_id,version,pending,revoked,updated_at,rule_version)
    VALUES(?,1,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET version=refund_access.version+1,pending=excluded.pending,
    revoked=CASE WHEN excluded.pending=1 THEN refund_access.revoked ELSE excluded.revoked END,
    updated_at=excluded.updated_at,rule_version=excluded.rule_version`)
    .bind(id,Number(!full),JSON.stringify(revoked),now,ruleVersion).run();
  db.prepare('UPDATE payment_orders SET fulfillment_revision=fulfillment_revision+1,updated_at=? WHERE id=?')
    .bind(now,id).run();
  if(full)withdrawServices(id,revoked,now);
  else db.prepare('UPDATE review_previews SET expires_at=0 WHERE order_id=?').bind(id).run();
  chatEvent(id,full?'refund':'refund_review',now);
}
