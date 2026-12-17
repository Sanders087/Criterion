import {packageById} from './criterion/packages.ts';

const home = 'https://criterion.andreyvitko.com/';
export const deliveryWindow = 12 * 60 * 60 * 1000;
// Bound how long a visitor ID is retained for an abandoned, still-open checkout.
export const openOrderRetention = 7 * 24 * 60 * 60 * 1000;
export const clientIdPattern = /^[1-9][0-9]{9,19}$/;

// Keep the SDK's decimal string intact; it can exceed JavaScript's safe integer range.
export function metrikaClientId(cookie) {
  const values = (cookie || '').split(';').map(part => part.trim()).filter(part => part.startsWith('_ym_uid='));
  if (values.length !== 1) return undefined;
  const id = values[0].slice('_ym_uid='.length);
  return clientIdPattern.test(id) ? id : undefined;
}

export function canAttributePurchase(env, config) {
  return Boolean(env.METRIKA_MEASUREMENT_TOKEN?.trim()) &&
    [home, home.slice(0,-1)].includes(env.AUTH_PUBLIC_URL) && config.origin + '/' === home &&
    env.TBANK_MODE === 'live' && /^[0-9]{5,24}$/.test(config.terminalKey) &&
    config.apiUrl === 'https://securepay.tinkoff.ru/v2/';
}

function reserve(db, now) {
  const row = db.prepare(`SELECT m.order_id,m.client_id,m.transaction_id,m.confirmed_at,m.attempts,
      e.amount,json_extract(p.package_snapshot,'$.id') AS sku
      FROM metrika_purchases m JOIN payment_orders p ON p.id=m.order_id
      JOIN payment_events e ON e.order_id=p.id AND e.status='CONFIRMED' AND e.amount=p.amount
      WHERE m.confirmed_at>? AND m.next_at<=? AND p.status='CONFIRMED' AND p.is_test=0
      ORDER BY m.next_at,m.confirmed_at LIMIT 1`).bind(now-deliveryWindow,now).first();
  if (!row) return null;
  // A competing worker may reserve it or a refund may remove it after the read.
  const claimed = db.prepare(`UPDATE metrika_purchases SET attempts=attempts+1,next_at=?
    WHERE order_id=? AND attempts=? AND next_at<=?`).bind(now+60_000,row.order_id,row.attempts,now).run();
  return claimed.meta.changes ? {...row,attempts:row.attempts+1} : null;
}

// A confirmation can arrive after checkout in a webhook or background reconciliation.
// The stable analytics-only transaction ID also covers a process exit after delivery.
export async function flushMetrikaPurchases({db, token, fetchImpl=fetch, now=Date.now}) {
  const result = {sent:0,retried:0,dropped:0};
  if (!db.prepare('SELECT 1 FROM metrika_purchases LIMIT 1').first()) return result;
  const start = now();
  const stale = `
    confirmed_at<=? OR (confirmed_at IS NULL AND created_at<=?) OR confirmed_at-created_at>=? OR
    EXISTS (SELECT 1 FROM payment_orders p WHERE p.id=order_id AND (p.is_test=1 OR
      p.status IN ('INIT_FAILED','REJECTED','CANCELED','DEADLINE_EXPIRED','REVERSED','REFUNDED','PARTIAL_REFUNDED')))`;
  const cutoffs = [start-deliveryWindow,start-openOrderRetention,openOrderRetention];
  if (db.prepare('SELECT 1 FROM metrika_purchases WHERE '+stale+' LIMIT 1').bind(...cutoffs).first())
    result.dropped = db.prepare('DELETE FROM metrika_purchases WHERE '+stale).bind(...cutoffs).run().meta.changes;
  if (!token?.trim()) return result;

  for (let i=0; i<10; i++) {
    const row = reserve(db,now());
    if (!row) break;
    const finish = () => db.prepare('DELETE FROM metrika_purchases WHERE order_id=? AND attempts=?')
      .bind(row.order_id,row.attempts).run().meta.changes;
    const product = packageById(row.sku);
    if (!product || !clientIdPattern.test(row.client_id) || !Number.isSafeInteger(row.amount) || row.amount<=0) {
      result.dropped += finish();
      continue;
    }
    // Price and revenue both use major currency units, from the accepted bank event.
    const rubles = (row.amount/100).toFixed(2);
    const body = new URLSearchParams({
      tid:'114907959',ms:token,cid:row.client_id,t:'event',dl:home,et:String(Math.floor(row.confirmed_at/1000)),
      pa:'purchase',ti:row.transaction_id,tr:rubles,cu:'RUB',pr1id:product.id,pr1nm:product.name,pr1pr:rubles,pr1qt:'1',
    });
    let status;
    try {
      const response = await fetchImpl('https://mc.yandex.ru/collect',{method:'POST',body,
        signal:AbortSignal.timeout(4000),redirect:'error',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer'});
      status = response.status;
      await response.body?.cancel();
    } catch { /* Retry using the same transaction ID. Never log the request or provider body. */ }
    if (status===200) result.sent += finish();
    else {
      // The collector also returns 400 for a disabled protocol or a rotated token.
      // Keep the event eligible for a corrected configuration within the delivery window.
      const delay = Math.min(15*60_000,15_000*2**Math.min(6,row.attempts-1));
      result.retried += db.prepare('UPDATE metrika_purchases SET next_at=? WHERE order_id=? AND attempts=?')
        .bind(now()+delay,row.order_id,row.attempts).run().meta.changes;
    }
  }
  return result;
}
