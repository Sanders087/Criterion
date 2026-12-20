import {openOrderReview} from './order-review';
import { env } from '../runtime';
import { adminRoles, recordAdminAction } from './admin-access';
import { HttpError } from './app-error';
import { demoContract } from './domain';
import { packageById, packageContents, type OrderSnapshot, type PackageId } from './packages';
import { BANK_RANK } from './tbank';

type TestAction = 'confirm' | 'cancel';

function requireAdmin(actor: string) {
  if (!adminRoles(actor).admin) throw new HttpError(403, 'Создавать и изменять тестовые заказы может администратор.');
}

function insertTestPayment(id: string, documentId: string, owner: string, packageId: PackageId, actor: string) {
  const pack = packageById(packageId);
  if (!pack) throw new HttpError(400, 'Неизвестный пакет.');
  const snapshot: OrderSnapshot = {
    id: pack.id, name: pack.name, amount: pack.amount, signature: pack.signature,
    video: pack.video, consultationMinutes: pack.consultationMinutes, contents: packageContents(pack),
    terms: ['Тестовый заказ для проверки выдачи результатов. Денежных списаний нет.'],
  };
  const now = Date.now();
  env.DB.prepare(`INSERT INTO payment_orders
    (id,document_id,owner,is_test,active_document,amount,terminal_key,status,status_rank,created_at,updated_at,package_snapshot)
    VALUES (?,?,?,1,?,?,'','NEW',?,?,?,?)`)
    .bind(id,documentId,owner,documentId,pack.amount,BANK_RANK.NEW,now,now,JSON.stringify(snapshot)).run();
  recordAdminAction(actor,'test_order.created',id);
}

export function createTestOrder(actor: string, requestId: string, packageId: PackageId, owner = actor) {
  const db = env.DB;
  return db.writeTransaction(() => {
    requireAdmin(actor);
    // The creation request ID doubles as the first order ID. Retries cannot create a second document.
    const previous = db.prepare(`SELECT p.document_id AS documentId,p.owner,p.is_test,
      json_extract(p.package_snapshot,'$.id') AS packageId,
      EXISTS (SELECT 1 FROM admin_events e WHERE e.actor=? AND e.target=p.id AND e.action='test_order.created') AS createdByActor
      FROM payment_orders p WHERE p.id=?`).bind(actor,requestId)
      .first<{documentId:string;owner:string;is_test:number;packageId:PackageId;createdByActor:number}>();
    if (previous) {
      if (!previous.is_test || !previous.createdByActor || previous.owner !== owner || previous.packageId !== packageId)
        throw new HttpError(409, 'Такой запрос уже обработан с другими параметрами.');
      return {documentId:previous.documentId,orderId:requestId};
    }
    const recipient=db.prepare('SELECT status FROM accounts WHERE id=?').bind(owner).first<{status:string}>();
    if (!recipient) throw new HttpError(404, 'Аккаунт с таким ID не найден.');
    if (recipient.status!=='active') throw new HttpError(409, 'Для тестового заказа нужен действующий аккаунт.');

    const doc = demoContract();
    doc.id = crypto.randomUUID();
    doc.title = 'Тестовый заказ · ' + doc.id.slice(0,8);
    db.prepare(`INSERT INTO documents
      (id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package,is_test)
      VALUES (?,?,?,?,?,?,0,?,?,'unpaid',?,1)`)
      .bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.createdAt,doc.updatedAt,packageId).run();
    insertTestPayment(requestId,doc.id,owner,packageId,actor);
    return {documentId:doc.id,orderId:requestId};
  });
}

// Called only by the owner through the normal package selector. Keep old attempts immutable.
export function selectTestPackage(documentId: string, owner: string, packageId: PackageId) {
  const db = env.DB;
  db.writeTransaction(() => {
    const doc = db.prepare(`SELECT billing_state,lock_until FROM documents WHERE id=? AND owner=? AND is_test=1`)
      .bind(documentId,owner).first<{billing_state:string;lock_until:number|null}>();
    if (!doc) throw new HttpError(404, 'Тестовый договор не найден.');
    if (doc.billing_state !== 'unpaid' || (doc.lock_until && doc.lock_until > Date.now()))
      throw new HttpError(409, 'Состояние договора изменилось. Обновите страницу.');
    const active = db.prepare(`SELECT id,status,is_test,json_extract(package_snapshot,'$.id') AS packageId
      FROM payment_orders WHERE active_document=? AND owner=?`).bind(documentId,owner)
      .first<{id:string;status:string;is_test:number;packageId:PackageId}>();
    if (active) {
      if (!active.is_test || active.status !== 'NEW') throw new HttpError(409, 'Проверьте состояние заказа.');
      if (active.packageId === packageId) return;
      cancelPending(active.id,owner);
    }
    db.prepare('UPDATE documents SET selected_package=? WHERE id=? AND owner=? AND is_test=1')
      .bind(packageId,documentId,owner).run();
    insertTestPayment(crypto.randomUUID(),documentId,owner,packageId,owner);
  });
}

function cancelPending(id: string, actor: string) {
  const updated = env.DB.prepare(`UPDATE payment_orders SET status='CANCELED',status_rank=?,active_document=NULL,updated_at=?
    WHERE id=? AND is_test=1 AND status='NEW'`).bind(BANK_RANK.CANCELED,Date.now(),id).run();
  if (updated.meta.changes !== 1) throw new HttpError(409, 'Тестовый заказ уже изменился.');
  recordAdminAction(actor,'test_order.canceled',id);
}

export function changeTestOrder(actor: string, orderId: string, action: TestAction, asOwner = false) {
  const db = env.DB;
  return db.writeTransaction(() => {
    if (!asOwner) requireAdmin(actor);
    const order = db.prepare(`SELECT p.document_id,p.owner,p.status,p.active_document,d.billing_state,d.selected_package,
      json_extract(p.package_snapshot,'$.id') AS packageId
      FROM payment_orders p JOIN documents d ON d.id=p.document_id AND d.owner=p.owner
      WHERE p.id=? AND p.is_test=1 AND d.is_test=1 AND (?=0 OR p.owner=?)`).bind(orderId,Number(asOwner),actor)
      .first<{document_id:string;owner:string;status:string;active_document:string|null;
        billing_state:string;selected_package:PackageId;packageId:PackageId}>();
    if (!order) throw new HttpError(404, 'Тестовый заказ не найден.');
    const status = action === 'confirm' ? 'CONFIRMED' : 'CANCELED';
    const result = {orderId,documentId:order.document_id,status};
    if (order.status === status) return result;
    if (order.status !== 'NEW' || order.active_document !== order.document_id ||
        order.billing_state !== 'unpaid' || order.packageId !== order.selected_package)
      throw new HttpError(409, 'Заказ уже изменился. Обновите страницу.');
    if (action === 'cancel') {
      cancelPending(orderId,actor);
    } else {
      db.prepare(`UPDATE payment_orders SET status='CONFIRMED',status_rank=?,updated_at=?
        WHERE id=? AND is_test=1`).bind(BANK_RANK.CONFIRMED,Date.now(),orderId).run();
      db.prepare("UPDATE documents SET billing_state='paid' WHERE id=? AND owner=? AND is_test=1")
        .bind(order.document_id,order.owner).run();
      openOrderReview(orderId,Date.now());
      recordAdminAction(actor,'test_order.confirmed',orderId);
    }
    return result;
  });
}
