import {deliveryWindow,openOrderRetention,clientIdPattern} from './metrika-purchases.mjs';
const origin='https://criterion.andreyvitko.com';
export function rememberMetrikaPayment(db,orderId,clientId){
  if(!clientId || !clientIdPattern.test(clientId)) return;
  db.prepare('INSERT OR IGNORE INTO metrika_payments(order_id,client_id,updated_at) VALUES(?,?,?)').bind(orderId,clientId,Date.now()).run();
}

// Only this attribution can expire. Never remove the order, event, or the
// deduplication record. Use the first matching confirmed event, not updated_at.
export function forgetExpiredGoalIds(db,now=Date.now()) {
  const expired = `SELECT m.order_id FROM metrika_payments m
    JOIN payment_orders p ON p.id=m.order_id
    LEFT JOIN payment_events e ON e.order_id=p.id AND e.status='CONFIRMED' AND e.amount=p.amount
    WHERE m.client_id IS NOT NULL AND (
      m.state<>'pending' OR p.is_test=1 OR
      p.status IN ('INIT_FAILED','REJECTED','CANCELED','DEADLINE_EXPIRED','REVERSED','REFUNDED','PARTIAL_REFUNDED') OR
      (e.created_at IS NULL AND p.created_at<=?) OR
      e.created_at<=? OR e.created_at>=p.created_at+?
    )`;
  const limits=[now-openOrderRetention,now-deliveryWindow,openOrderRetention];
  if (!db.prepare(expired+' LIMIT 1').bind(...limits).first()) return 0;
  return db.prepare(`UPDATE metrika_payments SET client_id=NULL,
    state=CASE WHEN state='pending' THEN 'expired' ELSE state END,
    updated_at=CASE WHEN state='pending' THEN ? ELSE updated_at END
    WHERE order_id IN (${expired})`).bind(now,...limits).run().meta.changes;
}

export async function deliverMetrikaPayments(db,{token=process.env.METRIKA_MEASUREMENT_TOKEN,publicUrl=process.env.AUTH_PUBLIC_URL,send=fetch,now=Date.now()}={}){
  forgetExpiredGoalIds(db,now);
  if(!token?.trim()||![origin,origin+'/'].includes(publicUrl))return;
  const rows=db.prepare(`SELECT m.order_id,m.client_id,e.created_at AS confirmed_at
    FROM metrika_payments m JOIN payment_orders p ON p.id=m.order_id
    JOIN payment_events e ON e.order_id=p.id AND e.status='CONFIRMED' AND e.amount=p.amount
    WHERE m.state='pending' AND m.client_id IS NOT NULL AND p.is_test=0 AND p.status='CONFIRMED'
    AND e.created_at>? AND e.created_at<=? AND e.created_at<p.created_at+? LIMIT 20`)
    .bind(now-deliveryWindow,now,openOrderRetention).all().results;
  for(const row of rows){
    if (!clientIdPattern.test(row.client_id)) {
      db.prepare("UPDATE metrika_payments SET state='expired',client_id=NULL,updated_at=? WHERE order_id=? AND state='pending'").bind(now,row.order_id).run();
      continue;
    }
    // The payment goal is one-shot. Delete ClientID in the same commit that
    // reserves delivery so a crash cannot leave a permanent link to the visit.
    const claimed=db.prepare(`UPDATE metrika_payments SET state='sending',client_id=NULL,updated_at=?
      WHERE order_id=? AND state='pending' AND client_id=? AND EXISTS
        (SELECT 1 FROM payment_orders p WHERE p.id=metrika_payments.order_id AND p.status='CONFIRMED' AND p.is_test=0)`)
      .bind(now,row.order_id,row.client_id).run().meta.changes;
    if(!claimed)continue;
    let state='uncertain';
    try{
      const body=new URLSearchParams({tid:'114907959',cid:String(row.client_id),t:'event',ea:'payment_success',dl:origin+'/',et:String(Math.floor(Number(row.confirmed_at)/1000)),ms:token});
      const response=await send('https://mc.yandex.ru/collect',{method:'POST',body,signal:AbortSignal.timeout(5000),redirect:'error',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer'});
      state=response.status===200&&(await response.text()).trim()==='<!-- OK -->'?'sent':response.status===400?'rejected':'uncertain';
    }catch{/* Never log the token, request or provider response. */}
    db.prepare("UPDATE metrika_payments SET state=?,updated_at=? WHERE order_id=? AND state='sending'").bind(state,Date.now(),row.order_id).run();
  }
}
export function startMetrikaPayments(getDatabase){
  let running=false;
  const run=async()=>{if(running)return;running=true;try{await deliverMetrikaPayments(getDatabase())}catch{console.warn('Metrika delivery unavailable')}finally{running=false}};
  const timer=setInterval(run,15000);timer.unref();void run();return timer;
}
