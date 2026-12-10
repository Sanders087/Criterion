const origin='https://criterion.andreyvitko.com';
export function metrikaClientId(request){
 if(process.env.AUTH_PUBLIC_URL!==origin)return undefined;
 const value=request.headers.get('cookie')?.split(';').map(v=>v.trim()).find(v=>v.startsWith('_ym_uid='))?.slice(8);
 return value&&/^\d{1,32}$/.test(value)?value:undefined;
}
export function rememberMetrikaPayment(db,orderId,clientId){
 if(!clientId||!/^\d{1,32}$/.test(clientId))return;
 db.prepare('INSERT OR IGNORE INTO metrika_payments(order_id,client_id,updated_at) VALUES(?,?,?)').bind(orderId,clientId,Date.now()).run();
}
// Claim before sending: duplicate notifications cannot create duplicate submissions.
// Ambiguous delivery needs review, never a blind retry.
export async function deliverMetrikaPayments(db,{token=process.env.METRIKA_MEASUREMENT_TOKEN,publicUrl=process.env.AUTH_PUBLIC_URL,send=fetch,now=Date.now()}={}){
 if(!token||publicUrl!==origin)return;
 const rows=db.prepare(`SELECT m.order_id,m.client_id,min(e.created_at) AS confirmed_at
 FROM metrika_payments m JOIN payment_orders p ON p.id=m.order_id
 JOIN payment_events e ON e.order_id=p.id AND e.status='CONFIRMED'
 WHERE m.state='pending' AND p.is_test=0 GROUP BY m.order_id LIMIT 20`).all().results;
 for(const row of rows){
  if(now-Number(row.confirmed_at)>12*3600000){db.prepare("UPDATE metrika_payments SET state='expired',updated_at=? WHERE order_id=? AND state='pending'").bind(now,row.order_id).run();continue;}
  if(!db.prepare("UPDATE metrika_payments SET state='sending',updated_at=? WHERE order_id=? AND state='pending'").bind(now,row.order_id).run().meta.changes)continue;
  let state='uncertain';
  try{
   const body=new URLSearchParams({tid:'114907959',cid:String(row.client_id),t:'event',ea:'payment_success',dl:origin+'/',et:String(Math.floor(Number(row.confirmed_at)/1000)),ms:token});
   const response=await send('https://mc.yandex.ru/collect',{method:'POST',body,signal:AbortSignal.timeout(5000),redirect:'error'});
   state=response.status===200&&(await response.text()).trim()==='<!-- OK -->'?'sent':response.status===400?'rejected':'uncertain';
  }catch{/* Never log the token, request or provider response. */}
  db.prepare('UPDATE metrika_payments SET state=?,updated_at=? WHERE order_id=?').bind(state,Date.now(),row.order_id).run();
 }
}
export function startMetrikaPayments(getDatabase){
 if(!process.env.METRIKA_MEASUREMENT_TOKEN||process.env.AUTH_PUBLIC_URL!==origin)return;
 let running=false;
 const run=async()=>{if(running)return;running=true;try{await deliverMetrikaPayments(getDatabase())}catch{console.warn('Metrika delivery unavailable')}finally{running=false}};
 const timer=setInterval(run,15000);timer.unref();void run();return timer;
}
