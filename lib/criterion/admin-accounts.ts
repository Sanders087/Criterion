import {env} from '../runtime';
import {adminRoles} from './admin-access';
import {HttpError} from './app-error';

export const accountActions = ['block','unblock','archive','restore','revokeSessions','delete'] as const;
export const accountReasons = ['support_request','security','duplicate','test_cleanup','administration'] as const;
type Action = typeof accountActions[number];
type Reason = typeof accountReasons[number];
type Status = 'active' | 'blocked' | 'archived';
type Account = {id:string;email:string;verifiedAt:number|null;createdAt:number;status:Status;version:number;
  activeSessions:number;documentCount:number;orderCount:number;hasMaterials:number};
export type ManagedAccount = Omit<Account,'hasMaterials'> & {hasMaterials:boolean;allowedActions:Action[]};

function configuredStaff(id: string) {
  return [env.CRITERION_ADMIN_IDS,env.CRITERION_SUPPORT_IDS,env.CRITERION_ORDER_OPERATORS]
    .some(ids => ids?.split(',').some(entry => entry.trim() === id));
}

function findManagedAccount(actor: string, id: string): ManagedAccount | null {
  const account=env.DB.prepare(`SELECT a.id,a.email,a.created_at AS createdAt,a.email_verified_at AS verifiedAt,
    a.status,a.management_version AS version,
    (SELECT count(*) FROM sessions WHERE account_id=a.id AND expires_at>?) AS activeSessions,
    (SELECT count(*) FROM documents WHERE owner=a.id) AS documentCount,
    (SELECT count(*) FROM payment_orders p LEFT JOIN checkout_emails c ON c.order_id=p.id
      WHERE p.owner=a.id OR c.account_id=a.id) AS orderCount,
    EXISTS(SELECT 1 FROM materials WHERE owner=a.id) AS hasMaterials
    FROM accounts a WHERE a.id=?`).bind(Date.now(),id).first<Account>();
  if (!account) return null;
  const allowedActions: Action[]=[];
  if (actor !== id && !configuredStaff(id) && !adminRoles(id).admin) {
    if (account.status === 'active') allowedActions.push('block','archive','revokeSessions');
    if (account.status === 'blocked') allowedActions.push('unblock','archive');
    if (account.status === 'archived') {
      allowedActions.push('restore');
      if (!account.documentCount && !account.orderCount && !account.hasMaterials) allowedActions.push('delete');
    }
  }
  return {...account,hasMaterials:Boolean(account.hasMaterials),allowedActions};
}

export function managedAccount(actor: string, id: string): ManagedAccount {
  const account=findManagedAccount(actor,id);
  if (!account) throw new HttpError(404,'Аккаунт не найден.');
  return account;
}

export function changeManagedAccount(actor: string, id: string, action: Action, expectedVersion: number, reason: Reason) {
  const db=env.DB;
  const result=db.writeTransaction(() => {
    const isActive=db.prepare("SELECT 1 FROM accounts WHERE id=? AND status='active'").bind(actor).first();
    if (!isActive || !adminRoles(actor).admin) return new HttpError(403,'Недостаточно прав для управления аккаунтом.');
    const current=findManagedAccount(actor,id);
    if (!current) return new HttpError(404,'Аккаунт не найден.');
    if (current.version !== expectedVersion) return new HttpError(409,'Аккаунт изменился. Обновите карточку.');
    if (!current.allowedActions.includes(action)) return new HttpError(409,'Действие недоступно для этого аккаунта в его текущем состоянии.');

    if (['revokeSessions','block','archive','delete'].includes(action)) {
      db.prepare('DELETE FROM sessions WHERE account_id=?').bind(id).run();
      db.prepare('DELETE FROM email_tokens WHERE account_id=?').bind(id).run();
      db.prepare('DELETE FROM login_links WHERE account_id=?').bind(id).run();
    }
    if (action === 'archive') db.prepare('DELETE FROM staff_roles WHERE account_id=?').bind(id).run();
    if (action === 'delete') {
      db.prepare('DELETE FROM accounts WHERE id=?').bind(id).run();
    } else {
      const next: Record<Exclude<Action,'delete'>,Status> = {block:'blocked',unblock:'active',archive:'archived',restore:'active',revokeSessions:current.status};
      db.prepare('UPDATE accounts SET status=?,management_version=management_version+1 WHERE id=?')
        .bind(next[action],id).run();
    }
    db.prepare('INSERT INTO admin_events(id,actor,action,target,reason_code,created_at) VALUES(?,?,?,?,?,?)')
      .bind(crypto.randomUUID(),actor,'account.'+action,id,reason,Date.now()).run();
    return action === 'delete' ? {account:null,deleted:true} : {account:managedAccount(actor,id)};
  });
  if (result instanceof HttpError) throw result;
  return result;
}
