import {isProbeDatabase} from '../../db/sqlite.mjs';
import { env } from '../runtime';
import { identity, HttpError } from './server';

export type StaffPermission = 'admin' | 'support' | 'operator';

function configuredIds(setting: string | undefined) {
  return (setting || '').split(',').map(id => id.trim()).filter(Boolean);
}
export function isConfiguredAdmin(id: string) {
  return configuredIds(env.CRITERION_ADMIN_IDS).includes(id);
}
function environmentRoles(id: string) {
  return {
    admin: isConfiguredAdmin(id),
    support: configuredIds(env.CRITERION_SUPPORT_IDS).includes(id),
    operator: configuredIds(env.CRITERION_ORDER_OPERATORS).includes(id),
  };
}
export function adminRoles(accountId: string) {
  const grant = environmentRoles(accountId);
  const rows: {role:string|null}[] = env.DB.prepare(`SELECT r.role FROM accounts a
    LEFT JOIN staff_roles r ON r.account_id=a.id WHERE a.id=? AND a.status='active'`).bind(accountId).all().results;
  if (!rows.length) return {admin:false,support:false,operator:false};
  const admin = grant.admin || rows.some(r => r.role === 'admin');
  return {admin, support:admin || grant.support || rows.some(r => r.role==='support'),
    operator:admin || grant.operator || rows.some(r => r.role==='operator')};
}
export async function requireStaff(permission: StaffPermission) {
  const account = await identity();
  if (!adminRoles(account.userId)[permission]) throw new HttpError(403,'Недостаточно прав для этого раздела.');
  return account;
}

export function recordAdminAction(actorId: string, action: string, target: string) {
  env.DB.prepare('INSERT INTO admin_events(id,actor,action,target,created_at) VALUES(?,?,?,?,?)')
    .bind(crypto.randomUUID(),actorId,action,target,Date.now()).run();
}

export function configuredReviewer() {
  // The health check has an isolated in-memory DB with one synthetic operator.
  if(isProbeDatabase())return env.DB.prepare("SELECT account_id FROM staff_roles WHERE role='admin' LIMIT 1").first<{account_id:string}>()?.account_id;
  return env.CRITERION_REVIEWER_ID?.trim();
}
export function activeReviewer(id?:string|null) {
  return Boolean(id && id===configuredReviewer() && adminRoles(id).operator &&
    env.DB.prepare("SELECT 1 FROM accounts WHERE id=? AND status='active' AND email_verified_at IS NOT NULL").bind(id).first());
}
export function hasFulfillmentOperator() {
  return activeReviewer(configuredReviewer());
}

export function listStaff(page: number, query: string, actor: string) {
  const configured = [...configuredIds(env.CRITERION_ADMIN_IDS), ...configuredIds(env.CRITERION_ORDER_OPERATORS),
    ...configuredIds(env.CRITERION_SUPPORT_IDS)];
  const filter = query ? '(a.id=? OR a.email=? COLLATE NOCASE)'
    : '(a.id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM staff_roles r WHERE r.account_id=a.id))';
  const params = query ? [query,query] : [JSON.stringify(configured)];
  const {results} = env.DB.prepare(`SELECT a.id,a.email,a.email_verified_at,a.status,
    EXISTS(SELECT 1 FROM staff_roles r WHERE r.account_id=a.id AND r.role='admin') AS dbAdmin,
    EXISTS(SELECT 1 FROM staff_roles r WHERE r.account_id=a.id AND r.role='operator') AS dbOperator,
    EXISTS(SELECT 1 FROM staff_roles r WHERE r.account_id=a.id AND r.role='support') AS dbSupport
    FROM accounts a WHERE ${filter} ORDER BY a.email,a.id LIMIT 26 OFFSET ?`).bind(...params,page*25).all();
  const accounts = results as {id:string;email:string;email_verified_at:number|null;status:string;dbAdmin:number;dbOperator:number;dbSupport:number}[];
  return {canDelegateAdmin:isConfiguredAdmin(actor), hasMore:accounts.length>25, staff:accounts.slice(0,25).map(r => {
    const id = String(r.id);
    return {id,email:String(r.email),verified:Boolean(r.email_verified_at),active:r.status==='active',
      environment:environmentRoles(id),assigned:{admin:Boolean(r.dbAdmin),operator:Boolean(r.dbOperator),support:Boolean(r.dbSupport)}};
  })};
}

export function changeStaffRole(actor: string, accountId: string, role: StaffPermission, enabled: boolean, expectedEnabled?: boolean) {
  const locked = environmentRoles(accountId);
  if (locked.admin || locked[role]) throw new HttpError(409,'Эти права заданы в переменных запуска.');
  const db = env.DB;
  const found = db.writeTransaction(() => {
    const activeActor=db.prepare("SELECT 1 FROM accounts WHERE id=? AND status='active'").bind(actor).first();
    if (!activeActor || !adminRoles(actor).admin || (role==='admin' && !isConfiguredAdmin(actor)))
      return new HttpError(403,'Назначение этой роли недоступно.');
    const current=db.prepare('SELECT email_verified_at,status,password_hash FROM accounts WHERE id=?').bind(accountId).first<{email_verified_at:number|null;status:string;password_hash:string}>();
    if (!current) return false;
    if (enabled && current.status!=='active') return new HttpError(409,'Сначала восстановите доступ к аккаунту.');
    if (enabled&&!current.email_verified_at) return new HttpError(409,'Перед назначением роли сотруднику нужно подтвердить email.');
    if(enabled&&current.password_hash==='')return new HttpError(409,'Сначала сотруднику нужно задать пароль через «Забыли пароль?».');
    if (expectedEnabled!==undefined) {
      const assigned=Boolean(db.prepare('SELECT 1 FROM staff_roles WHERE account_id=? AND role=?').bind(accountId,role).first());
      if (assigned!==expectedEnabled && assigned!==enabled)
        return new HttpError(409,'Роль уже изменилась. Обновите карточку сотрудника.');
    }
    const change = enabled
      ? db.prepare('INSERT INTO staff_roles(account_id,role) VALUES(?,?) ON CONFLICT DO NOTHING').bind(accountId,role).run()
      : db.prepare('DELETE FROM staff_roles WHERE account_id=? AND role=?').bind(accountId,role).run();
    if (change.meta.changes && enabled) {
      db.prepare("DELETE FROM sessions WHERE account_id=? AND login_method='email'").bind(accountId).run();
      db.prepare('DELETE FROM login_links WHERE account_id=?').bind(accountId).run();
    }
    if (change.meta.changes) recordAdminAction(actor, enabled?'role.grant':'role.revoke', accountId+':'+role);
    return true;
  });
  if (found instanceof HttpError) throw found;
  if (!found) throw new HttpError(404,'Аккаунт не найден.');
}
