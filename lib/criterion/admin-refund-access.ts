import {z} from 'zod';
import {env} from '../runtime';
import {HttpError} from './app-error';
import {adminRoles,recordAdminAction} from './admin-access';
import {chatEvent} from './chat-events';
import {kickContractMail} from './contract-mail';
import {kickIssueMail} from './issue-mail';
import {kickConsultationMail} from './consultation-mail';
import {services,ruleVersion,type Service} from './refund-access';
import {includedServices,withdrawServices} from './refund-ledger';
import {continuePaidReview} from './review-handoffs';

const list=z.array(z.enum(services)).max(services.length).refine(items=>new Set(items).size===items.length);
export const decisionInput=z.object({version:z.number().int().nonnegative(),requestId:z.string().uuid(),
  revoked:list,reason:z.string().trim().min(5).max(500).refine(text=>!/[\r\n@]|https?:\/\/|www\.|(?:\d[\s()+-]*){10}/i.test(text)),confirmed:z.literal(true)}).strict();
type Decision=z.infer<typeof decisionInput>;
type Entry={version:number;at:number;author:string;reason:string;revoked:string;ruleVersion:number};
const stale=()=>new HttpError(409,'Статус возврата изменился. Обновите заказ и проверьте доступ.');
const labels:Record<Service,string>={contract:'договор и правки',review:'проверка и подписанные документы',
  video:'видеоразбор',consultation:'консультация'};

export function refundSummary(id:string){
  const db=env.DB;
  const row=db.prepare(`SELECT p.status,p.package_snapshot,ra.version,ra.pending,ra.revoked
    FROM payment_orders p LEFT JOIN refund_access ra ON ra.order_id=p.id WHERE p.id=?`).bind(id)
    .first<{status:string;package_snapshot:string;version:number|null;pending:number|null;revoked:string|null}>();
  if(!row)throw new HttpError(404,'Заказ не найден.');
  if(row.status!=='PARTIAL_REFUNDED')throw stale();
  const history=db.prepare(`SELECT version,created_at AS at,author,reason,revoked,rule_version AS ruleVersion
    FROM refund_decisions WHERE order_id=? ORDER BY version DESC LIMIT 50`).bind(id).all().results as Entry[];
  return {orderId:id,version:row.version??0,pending:row.pending!==0,included:includedServices(row.package_snapshot),
    revoked:list.parse(JSON.parse(row.revoked??'[]')),ruleVersion,
    history:history.map(e=>({...e,revoked:JSON.parse(e.revoked) as Service[]}))};
}

export function assignRefund(id:string,actor:string,input:Decision){
  const db=env.DB;
  const result=db.writeTransaction(()=>{
    if(!adminRoles(actor).admin)throw new HttpError(403,'Нужны права администратора.');
    const current=refundSummary(id);
    const revoked=services.filter(s=>input.revoked.includes(s));
    const encoded=JSON.stringify(revoked);
    const version=input.version+1;
    const past=db.prepare(`SELECT order_id,version,revoked,reason,author FROM refund_decisions WHERE request_id=?`)
      .bind(input.requestId).first<Entry&{order_id:string}>();
    if(past){
      if(past.order_id!==id||past.author!==actor||past.version!==version||past.reason!==input.reason||past.revoked!==encoded)throw stale();
      return current;
    }
    if(!current.pending||input.version!==current.version)throw stale();
    if(revoked.some(s=>!current.included.includes(s))||current.revoked.some(s=>!revoked.includes(s))
      ||revoked.length>=current.included.length)
      throw new HttpError(400,'Проверьте состав услуг. При частичном возврате должна сохраниться хотя бы одна оплаченная услуга.');
    const now=Date.now();
    db.prepare(`INSERT INTO refund_decisions(order_id,version,request_id,author,reason,revoked,created_at,rule_version)
      VALUES(?,?,?,?,?,?,?,?)`).bind(id,version,input.requestId,actor,input.reason,encoded,now,ruleVersion).run();
    db.prepare(`INSERT INTO refund_access(order_id,version,pending,revoked,updated_at,rule_version)
      VALUES(?,?,0,?,?,?) ON CONFLICT(order_id) DO UPDATE SET version=excluded.version,pending=0,
        revoked=excluded.revoked,updated_at=excluded.updated_at,rule_version=excluded.rule_version`)
      .bind(id,version,encoded,now,ruleVersion).run();
    withdrawServices(id,revoked,now);
    db.prepare('UPDATE payment_orders SET fulfillment_revision=fulfillment_revision+1,updated_at=? WHERE id=?')
      .bind(now,id).run();
    recordAdminAction(actor,'payment.refund_access',id);
    const resumed=revoked.includes('contract')&&!current.revoked.includes('contract')&&
      !revoked.includes('review')&&continuePaidReview(id,now);
    const remaining=current.included.filter(s=>!revoked.includes(s)).map(s=>labels[s]);
    chatEvent(id,'refund_allocated',now,undefined,undefined,
      'Сверка завершена. В заказе остаются '+remaining.join(', ')+'.'+
      (resumed?' Проверка продолжается по последней переданной версии. Доработка от клиента больше не требуется.':''));
    return refundSummary(id);
  });
  kickContractMail();kickIssueMail();kickConsultationMail();
  return result;
}
