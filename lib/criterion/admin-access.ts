import { env } from '../runtime';
import { identity, HttpError } from './server';

export type StaffPermission = 'admin' | 'support' | 'operator';
export type DelegatedRole = Exclude<StaffPermission,'admin'>;

function configuredIds(setting: string | undefined) {
  return (setting || '').split(',').map(id => id.trim()).filter(Boolean);
}
function environmentRoles(id: string) {
  return {
    admin: configuredIds(env.CRITERION_ADMIN_IDS).includes(id),
    support: configuredIds(env.CRITERION_SUPPORT_IDS).includes(id),
    operator: configuredIds(env.CRITERION_ORDER_OPERATORS).includes(id),
  };
}
export function adminRoles(accountId: string) {
  const grant = environmentRoles(accountId);
  if (grant.admin) return {admin:true, support:true, operator:true};
  const rows: {role:string}[] = env.DB.prepare('SELECT role FROM staff_roles WHERE account_id=?').bind(accountId).all().results;
  return {admin:false, support:grant.support || rows.some(r => r.role==='support'),
    operator:grant.operator || rows.some(r => r.role==='operator')};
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

export function hasFulfillmentOperator() {
  const configured = [...configuredIds(env.CRITERION_ADMIN_IDS), ...configuredIds(env.CRITERION_ORDER_OPERATORS)];
  return Boolean(env.DB.prepare(`SELECT 1 FROM accounts WHERE id IN (SELECT value FROM json_each(?))
    UNION ALL SELECT 1 FROM staff_roles WHERE role='operator' LIMIT 1`).bind(JSON.stringify(configured)).first());
}

export function listStaff(page: number, query: string) {
  const configured = [...configuredIds(env.CRITERION_ADMIN_IDS), ...configuredIds(env.CRITERION_ORDER_OPERATORS),
    ...configuredIds(env.CRITERION_SUPPORT_IDS)];
  const filter = query ? '(a.id=? OR a.email=? COLLATE NOCASE)'
    : '(a.id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM staff_roles r WHERE r.account_id=a.id))';
  const params = query ? [query,query] : [JSON.stringify(configured)];
  const {results} = env.DB.prepare(`SELECT a.id,a.email,a.email_verified_at,
    EXISTS(SELECT 1 FROM staff_roles r WHERE r.account_id=a.id AND r.role='operator') AS dbOperator,
    EXISTS(SELECT 1 FROM staff_roles r WHERE r.account_id=a.id AND r.role='support') AS dbSupport
    FROM accounts a WHERE ${filter} ORDER BY a.email,a.id LIMIT 26 OFFSET ?`).bind(...params,page*25).all();
  const accounts = results as {id:string;email:string;email_verified_at:number|null;dbOperator:number;dbSupport:number}[];
  return {hasMore:accounts.length>25, staff:accounts.slice(0,25).map(r => {
    const id = String(r.id);
    return {id,email:String(r.email),verified:Boolean(r.email_verified_at),environment:environmentRoles(id),assigned:{operator:Boolean(r.dbOperator),support:Boolean(r.dbSupport)}};
  })};
}

export function changeStaffRole(actor: string, accountId: string, role: DelegatedRole, enabled: boolean) {
  const locked = environmentRoles(accountId);
  if (locked.admin || locked[role]) throw new HttpError(409,'Эти права заданы в переменных запуска.');
  const db = env.DB;
  const found = db.writeTransaction(() => {
    const current=db.prepare('SELECT email_verified_at FROM accounts WHERE id=?').bind(accountId).first<{email_verified_at:number|null}>();
    if (!current) return false;
    if (enabled&&!current.email_verified_at) return new HttpError(409,'Перед назначением роли сотруднику нужно подтвердить email.');
    const change = enabled
      ? db.prepare('INSERT INTO staff_roles(account_id,role) VALUES(?,?) ON CONFLICT DO NOTHING').bind(accountId,role).run()
      : db.prepare('DELETE FROM staff_roles WHERE account_id=? AND role=?').bind(accountId,role).run();
    if (change.meta.changes) recordAdminAction(actor, enabled?'role.grant':'role.revoke', accountId+':'+role);
    return true;
  });
  if (found instanceof HttpError) throw found;
  if (!found) throw new HttpError(404,'Аккаунт не найден.');
}
