import { z } from 'zod';
import { env } from '../runtime';
import { SITE_MS } from '../payment-network.mjs';
import { adminRoles, recordAdminAction } from './admin-access';
import { HttpError, runtime } from './server';
import { applyBankState,rejectedCommandToVerify } from './payments';
import { bankAmount, bankConfig, bankId, bankRequest, successfulBankResponse, withPaymentOrder } from './tbank';

export const bankCommandInput = z.object({
  action:z.enum(['close_or_refund','refund']),
  expectedStatus:z.enum(['NEW','CONFIRMED']),
  expectedAmount:z.number().int().positive().safe(),
  requestId:z.string().uuid(),
  confirmed:z.literal(true),
}).strict();

type CommandInput = z.infer<typeof bankCommandInput>;
type CommandAction = CommandInput['action'];
type BankOrder = {
  operationId:string; status:string; amount:number; terminalKey:string; paymentId:string|null; isTest:number;
  activeDocument:string|null; hasLink:number; cancelRequestedAt:number;
};
type BankOutcome='pending'|'completed'|'declined';
type StoredCommand = {orderId:string;action:string;expectedStatus:string;amount:number;actor:string;requestId:string;outcome:BankOutcome};

function readOrder(id:string) {
  const row=env.DB.prepare(`SELECT p.operation_id AS operationId,p.status,p.amount,p.terminal_key AS terminalKey,p.payment_id AS paymentId,
    (p.is_test OR coalesce(d.is_test,0)) AS isTest,p.active_document AS activeDocument,
    (p.payment_url IS NOT NULL) AS hasLink,p.cancel_requested_at AS cancelRequestedAt
    FROM payment_orders p LEFT JOIN documents d ON d.id=p.document_id WHERE p.id=?`).bind(id).first<BankOrder>();
  if(!row) throw new HttpError(404,'Заказ не найден.');
  return row;
}

function availableAction(order:BankOrder):CommandAction|null {
  if(order.isTest || !order.paymentId || !bankId(order.paymentId) || !Number.isSafeInteger(order.amount) || order.amount<=0) return null;
  if(order.status==='CONFIRMED') return 'refund';
  if(order.status==='NEW' && order.activeDocument && order.hasLink && !order.cancelRequestedAt) return 'close_or_refund';
  return null;
}

function findCommand(orderId:string,requestId:string) {
  return env.DB.prepare(`SELECT order_id AS orderId,action,amount,expected_status AS expectedStatus,
    actor,request_id AS requestId,outcome FROM admin_bank_commands
    WHERE request_id=? OR (order_id=? AND outcome='pending') ORDER BY (request_id=?) DESC LIMIT 1`)
    .bind(requestId,orderId,requestId).first<StoredCommand>();
}

export type BankManagement = {actions:CommandAction[];pending:boolean;lastOutcome:BankOutcome|null};

export function bankManagement(id:string,allowManagement:boolean): BankManagement {
  const order=readOrder(id);
  const latest=env.DB.prepare('SELECT outcome FROM admin_bank_commands WHERE order_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1')
    .bind(id).first<{outcome:BankOutcome}>();
  const pending=latest?.outcome==='pending';
  const action=!pending && allowManagement ? availableAction(order) : null;
  return {actions:action?[action]:[],pending,lastOutcome:latest?.outcome??null};
}

function checkAdmin(actor:string) {
  const active=env.DB.prepare("SELECT 1 FROM accounts WHERE id=? AND status='active'").bind(actor).first();
  if(!active || !adminRoles(actor).admin) throw new HttpError(403,'Для операции нужны права администратора.');
}

function isReplay(id:string,actor:string,input:CommandInput) {
  const command=findCommand(id,input.requestId);
  if(!command) return false;
  if(command.orderId===id && command.requestId===input.requestId && command.action===input.action &&
      command.expectedStatus===input.expectedStatus && command.amount===input.expectedAmount && command.actor===actor) {
    if(command.outcome==='declined') throw new HttpError(409,'Банк отклонил предыдущий запрос. Проверьте причину в кабинете банка перед новой попыткой.');
    return true;
  }
  throw new HttpError(409,'Операция уже зарегистрирована. Откройте заказ и проверьте состояние платежа.');
}

function checkSelection(order:BankOrder,input:CommandInput) {
  if(availableAction(order)!==input.action || order.status!==input.expectedStatus || order.amount!==input.expectedAmount)
    throw new HttpError(409,'Состояние или сумма платежа изменились. Обновите карточку заказа.');
}

async function verifiedState(id:string,order:BankOrder,deadline:number) {
  const rejectedCommand=rejectedCommandToVerify(id);
  const state=await bankRequest(runtime(),'GetState',{PaymentId:order.paymentId},deadline);
  if(!successfulBankResponse(state) || state.OrderId!==id || state.TerminalKey!==order.terminalKey ||
      bankId(state.PaymentId)!==order.paymentId || typeof state.Status!=='string' || bankAmount(state.Amount)===null)
    throw new HttpError(502,'Не удалось подтвердить состояние этого платежа в банке.');
  await applyBankState(state,'bank_response',rejectedCommand);
  return state;
}

export async function manageBankOrder(id:string,actor:string,input:CommandInput) {
  checkAdmin(actor);
  if(isReplay(id,actor,input)) return;
  const order=readOrder(id);
  return withPaymentOrder(order.operationId,async()=>{
    checkSelection(order,input);
    const config=bankConfig(runtime());
    if(config.terminalKey!==order.terminalKey) throw new HttpError(409,'Для этого заказа нужен исходный терминал.');
    const deadline=performance.now()+SITE_MS;
    const before=await verifiedState(id,order,deadline);
    if(before.Status!==input.expectedStatus || bankAmount(before.Amount)!==order.amount)
      throw new HttpError(409,'Банк сообщил об изменении платежа. Обновите карточку и проверьте сумму.');
    // Commit the intent before calling Cancel. A lost reply, restart or second administrator must never redispatch it.
    const dispatch=env.DB.writeTransaction(()=>{
      checkAdmin(actor);
      if(isReplay(id,actor,input)) return false;
      const current=readOrder(id);
      checkSelection(current,input);
      if(current.paymentId!==order.paymentId || current.terminalKey!==order.terminalKey)
        throw new HttpError(409,'Платёж изменился. Обновите карточку заказа.');
      env.DB.prepare(`INSERT INTO admin_bank_commands(order_id,request_id,action,expected_status,amount,actor,created_at)
        VALUES(?,?,?,?,?,?,?)`).bind(id,input.requestId,input.action,input.expectedStatus,order.amount,actor,Date.now()).run();
      env.DB.prepare('UPDATE payment_orders SET reconcile_attempts=0,reconcile_next_at=0 WHERE id=?').bind(id).run();
      recordAdminAction(actor,'payment.'+input.action+'_requested',id);
      return true;
    });
    if(!dispatch) return;
    // A full cancellation/refund on a terminal with an online cash register uses the original receipt.
    // The local intent limits dispatch to once even if the gateway cannot acknowledge the bank's response.
    try {
      const reply=await bankRequest(runtime(),'Cancel',{PaymentId:order.paymentId,Amount:order.amount,ExternalRequestId:input.requestId},deadline);
      // Only documented definitive rejections (invalid parameters/status or insufficient merchant funds).
      // An unknown code or ambiguous identity stays pending, even when GetState still shows CONFIRMED.
      if(reply.Success===false && ['1','2','4','8','203','217','1238','3002'].includes(String(reply.ErrorCode)) &&
          (reply.PaymentId===undefined || bankId(reply.PaymentId)===order.paymentId) &&
          (reply.OrderId===undefined || reply.OrderId===id) &&
          (reply.TerminalKey===undefined || reply.TerminalKey===order.terminalKey) &&
          (reply.ExternalRequestId===undefined || reply.ExternalRequestId===input.requestId)) {
        env.DB.prepare("UPDATE admin_bank_commands SET rejection_reported=1 WHERE request_id=? AND outcome='pending'").bind(input.requestId).run();
      }
    } catch {
      // Only a new authenticated GetState or a verified bank notification may change local access.
    }
    try {
      await verifiedState(id,order,deadline);
    } catch {
      // A late bank notification or the existing read-only reconciliation can still resolve the outcome.
    }
    const outcome=findCommand(id,input.requestId)?.outcome;
    if(outcome==='declined') throw new HttpError(409,'Банк отклонил запрос. Уточните причину в кабинете банка перед новой попыткой.');
    if(outcome==='pending') recordAdminAction(actor,'payment.command_unconfirmed',id);
  });
}
