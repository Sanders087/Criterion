import {createHash} from 'node:crypto';
import {after} from 'next/server';
import {env} from '../runtime';
import {adminRoles} from './admin-access';
import {AppError, HttpError} from './app-error';
import {reportSuppressed} from './api-observability';
import {digest, randomToken} from './auth';
import {attachPaidGuestOrders, createPasswordlessAccount} from './checkout-email';
import {mailConfig} from './email-tokens';
import {mailReady, sendMail} from './mail';

const linkMinutes = 15;
const sessionSeconds = 14 * 86400;

type Account = {
  id: string;
  status: string;
  password_hash: string;
  management_version: number;
  email_verified_at: number | null;
};
type Link = {
  email: string;
  account_id: string | null;
  credential_hash: string | null;
  management_version: number | null;
};

function accountByEmail(email: string) {
  return env.DB.prepare(`SELECT id,status,password_hash,management_version,email_verified_at
    FROM accounts WHERE email=?`).bind(email).first<Account>();
}

function canUseLink(account: Account) {
  // Do not turn someone else's unverified password into a verified credential.
  if (account.status !== 'active' || (account.password_hash !== '' && !account.email_verified_at)) return false;
  const roles = adminRoles(account.id);
  return !roles.admin && !roles.operator && !roles.support;
}

function fingerprint(account: Account) {
  return createHash('sha256').update(account.password_hash).digest('hex');
}

function validForAccount(link: Link, account: Account | null) {
  // A registration link must never sign in to a subsequently created account.
  if (!account) return link.account_id === null;
  return account.id === link.account_id &&
    account.management_version === link.management_version &&
    fingerprint(account) === link.credential_hash && canUseLink(account);
}

export async function requestLoginLink(email: string) {
  const config = mailConfig();
  if (!mailReady(config)) throw new HttpError(503,'Вход по ссылке временно недоступен. Попробуйте позже.');
  const token = randomToken(), hash = await digest(token);
  const db = env.DB;
  const issued = db.writeTransaction(() => {
    const now = Date.now();
    db.prepare('DELETE FROM login_links WHERE expires_at<=?').bind(now).run();
    const account = accountByEmail(email);
    if (account && !canUseLink(account)) return false;
    db.prepare(`INSERT INTO login_links(token_hash,email,account_id,credential_hash,management_version,expires_at)
      VALUES (?,?,?,?,?,?)`).bind(hash,email,account?.id ?? null,account ? fingerprint(account) : null,
        account?.management_version ?? null,now + linkMinutes * 60000).run();
    return true;
  });
  const url = new URL('/auth',config.AUTH_PUBLIC_URL);
  url.hash = new URLSearchParams({action:'login',token}).toString();
  const message = {
    subject:'Вход в Criterion',
    text:`Откройте ссылку, чтобы войти в личный кабинет Criterion. Если вы впервые в сервисе, после входа появится ваш аккаунт.

${url.href}

Ссылка действует ${linkMinutes} минут и используется один раз. Никому её не пересылайте. Если вы не запрашивали вход, проигнорируйте это письмо.

Criterion`,
  };
  // Persist the hash before acknowledging the request. Provider latency must
  // not distinguish eligible mailboxes from accounts that cannot use a link.
  after(async () => {
    if (!issued) return;
    try {
      await sendMail(config,email,message,'criterion-login-' + crypto.randomUUID());
    } catch (error) {
      // A lost reply can mean the link already arrived. Revoke only a definite rejection.
      if (error instanceof AppError && error.code === 'MAIL_PROVIDER_REJECTED') {
        try { db.prepare('DELETE FROM login_links WHERE token_hash=?').bind(hash).run(); }
        catch (cause) { reportSuppressed(cause); }
      }
      reportSuppressed(error);
    }
  });
}

// All checks and the session write share a single synchronous SQLite transaction.
export async function consumeLoginLink(tokenHash: string, previousSession: string) {
  const token = randomToken();
  const [sessionHash, previousHash] = await Promise.all([
    digest(token),previousSession ? digest(previousSession) : null,
  ]);
  const db = env.DB;
  const result = db.writeTransaction(() => {
    const now = Date.now();
    const link = db.prepare(`SELECT email,account_id,credential_hash,management_version
      FROM login_links WHERE token_hash=? AND expires_at>?`).bind(tokenHash,now).first<Link>();
    if (!link) return null;
    const account = accountByEmail(link.email);
    if (!validForAccount(link,account)) {
      db.prepare('DELETE FROM login_links WHERE token_hash=?').bind(tokenHash).run();
      return null;
    }
    const active = previousHash && db.prepare(`SELECT s.account_id FROM sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.token_hash=? AND s.expires_at>? AND a.status='active'`).bind(previousHash,now).first<{account_id:string}>();
    if (active && active.account_id !== account?.id) {
      return new HttpError(409,'Сначала выйдите из текущего аккаунта, затем снова откройте ссылку из письма.');
    }
    const id = account?.id ?? createPasswordlessAccount(link.email,now);
    db.prepare('UPDATE accounts SET email_verified_at=COALESCE(email_verified_at,?) WHERE id=?').bind(now,id).run();
    db.prepare('DELETE FROM login_links WHERE email=?').bind(link.email).run();
    db.prepare('DELETE FROM sessions WHERE expires_at<=?').bind(now).run();
    db.prepare('DELETE FROM auth_limits WHERE expires_at<=?').bind(now).run();
    if (active) db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(previousHash).run();
    db.prepare(`INSERT INTO sessions(token_hash,account_id,expires_at,login_method) VALUES (?,?,?,'email')`)
      .bind(sessionHash,id,now + sessionSeconds * 1000).run();
    attachPaidGuestOrders(id);
    return {token,registered:!account,sessionSeconds};
  });
  if (!result) throw new HttpError(400,'Ссылка недействительна или уже использована. Запросите новую ссылку.');
  if (result instanceof HttpError) throw result;
  return result;
}
