import {deliveryAllowed} from './delivery-policy';
import {HttpError} from './app-error';
import {env} from '../runtime';

// The original schema has NOT NULL credential columns. Empty values are not
// valid credential hashes. A checkout never sets a password or grants a login.
export function createPasswordlessAccount(email:string,now:number) {
  const id='email:'+crypto.randomUUID();
  env.DB.prepare("INSERT INTO accounts (id,email,password_hash,salt,recovery_hash,created_at) VALUES (?,?,'','','',?)")
    .bind(id,email,now).run();
  return id;
}

// Called inside the order reservation transaction. Preserve the address that
// was used for this order, even after a later checkout or delayed notification.
export function registerCheckout(orderId:string,owner:string,receiptEmail:string,now:number,reviewerId:string|undefined) {
  const db=env.DB;
  const guest=owner.startsWith('guest:');
  const account=guest
    ? db.prepare('SELECT id,email,status FROM accounts WHERE email=?').bind(receiptEmail.toLowerCase()).first<{id:string,email:string,status:string}>()
    : db.prepare("SELECT id,email,status FROM accounts WHERE id=? AND status='active'").bind(owner).first<{id:string,email:string,status:string}>();
  // Compare the delivery account, never the independent receipt address. Reject
  // inside the reservation transaction with the same response for every denial.
  if(account ? account.status!=='active'||account.id===reviewerId : !guest)
    throw new HttpError(409,'Не удалось оформить заказ. Проверьте адрес или обратитесь в поддержку.');
  const email=account?.email??receiptEmail.toLowerCase();
  const id=account?.id??createPasswordlessAccount(email,now);
  db.prepare('INSERT INTO checkout_emails (order_id,account_id,email) VALUES (?,?,?)').bind(orderId,id,email).run();
  return !account;
}

// A claim moves every attempt on the document. Do not let a second
// settlement choose the mailbox or sidestep another order's delivery hold.
const claimable=`${deliveryAllowed('p.id')} AND NOT EXISTS(
  SELECT 1 FROM payment_orders sibling
  WHERE sibling.document_id=p.document_id AND sibling.id<>p.id
    AND sibling.status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED'))`;

// Only after proof of email ownership. Never move another order by matching
// an address alone. Keep the existing pre-payment draft owner until then.
export function attachPaidGuestOrders(accountId:string) {
  const db=env.DB;
  const items=db.prepare(`SELECT p.document_id,p.owner FROM checkout_emails c
    JOIN accounts a ON a.id=c.account_id AND a.email=c.email
    JOIN payment_orders p ON p.id=c.order_id AND p.is_test=0
    JOIN documents d ON d.id=p.document_id AND d.owner=p.owner AND (d.billing_state='paid' OR
      (d.billing_state='refunded' AND p.status='REFUNDED'))
    WHERE a.id=? AND ${claimable} AND a.email_verified_at IS NOT NULL AND a.status='active'
      AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED') AND p.owner LIKE 'guest:%'`)
    .bind(accountId).all().results as {document_id:string,owner:string}[];
  for(const row of items){
    const changed=db.prepare(`UPDATE documents SET owner=? WHERE id=? AND owner=?
      AND (lock_until IS NULL OR lock_until<?)`).bind(accountId,row.document_id,row.owner,Date.now()).run();
    if(changed.meta.changes)db.prepare('UPDATE payment_orders SET owner=? WHERE document_id=? AND owner=?')
      .bind(accountId,row.document_id,row.owner).run();
  }
}

// A bank notification may arrive after login, or an edit may have held a lock.
export function syncVerifiedPurchases(accountId:string) {
  const db=env.DB;
  const waiting=db.prepare(`SELECT 1 FROM checkout_emails c JOIN payment_orders p ON p.id=c.order_id
    JOIN documents d ON d.id=p.document_id AND d.owner=p.owner AND (d.billing_state='paid' OR
      (d.billing_state='refunded' AND p.status='REFUNDED'))
    WHERE c.account_id=? AND ${claimable} AND p.owner LIKE 'guest:%' AND p.status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED') LIMIT 1`)
    .bind(accountId).first();
  if(waiting)db.writeTransaction(()=>attachPaidGuestOrders(accountId));
}
