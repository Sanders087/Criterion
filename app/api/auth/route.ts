import {clearGuestCookie} from '../../../lib/criterion/guest';
import {attachPaidGuestOrders} from '../../../lib/criterion/checkout-email';
import { recordServerGoal } from '../../../lib/server/metrika-goals';
import { metrikaClientId } from '../../../lib/metrika-purchases.mjs';
import {checkLimit} from '../../../lib/criterion/rate-limit';
import {reportSuppressed} from '../../../lib/criterion/api-observability';
import {env} from '../../../lib/runtime';
import {insertCredentialSession} from '../../../lib/credential-session.mjs';
import {mailReady} from '../../../lib/criterion/mail';
import {mailConfig,issueEmail,mailRequest,skipMail} from '../../../lib/criterion/email-tokens';
import {z} from 'zod';
import {sameOrigin,clientAddress} from '../../../lib/criterion/request-security';
import {getChatGPTUser} from '../../chatgpt-auth';
import {digest,passwordHash,randomToken,equal,sessionToken,sessionCookie,getAccount} from '../../../lib/criterion/auth';
import {apiDefaults, apiRoute,HttpError,json,parseBodyJson} from '../../../lib/criterion/server';
export const GET = apiRoute('/api/auth', async () => {const [user,legacy]=await Promise.all([getAccount(),getChatGPTUser()]);return json({user,legacyAvailable:!!legacy,mailReady:mailReady(mailConfig())})});
export const POST = apiRoute('/api/auth', async (request:Request) => {
 if(!sameOrigin(request)||request.headers.get('sec-fetch-site')==='cross-site')throw new HttpError(403,'Запрос должен исходить из этого приложения.');
 if(!request.headers.get('content-type')?.includes('application/json'))throw new HttpError(415,'Ожидается JSON.');
 const raw=await request.text();if(raw.length>4096)throw new HttpError(413,'Слишком большой запрос.');
 const body=parseBodyJson(raw);
 const intent=z.object({action:z.enum(['register','login','logout','recover'])}).parse(body);
 const data=z.object({action:z.enum(['register','login','logout','recover']),email:z.string().trim().email().max(254).optional(),password:z.string().max(256).optional(),recoveryCode:z.string().max(100).optional(),linkLegacy:z.boolean().optional()}).parse(intent.action==='logout'?{action:'logout'}:body);
 const now=Date.now();
 if(data.action==='logout'){const token=sessionToken(request.headers);if(token)await env.DB!.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await digest(token)).run();const response=json({ok:true});response.headers.append('Set-Cookie',sessionCookie('',0));response.headers.append('Set-Cookie',clearGuestCookie());return response}
 const email=data.email?.toLowerCase();if(!email||!data.password)throw new HttpError(400,'Введите email и пароль.');
 // Atomic fixed-window limits, per IP and email. No secrets are stored in limit keys.
 const ip=clientAddress(request);
 await checkLimit('ip:'+ip,'auth_address',40,900000,now,ip!=='unknown');
 await checkLimit('email:'+email,'auth_recipient',10,900000,now,ip!=='unknown');
 let account=await env.DB!.prepare('SELECT * FROM accounts WHERE email=?').bind(email).first<{id:string,email:string,password_hash:string,salt:string,recovery_hash:string,status:'active'|'blocked'|'archived',management_version:number}>();
 let recoveryCode:string|undefined;
 if(data.action==='register'){
  if(data.password.length<12)throw new HttpError(400,'Пароль должен содержать не менее 12 символов.');
  if(account)throw new HttpError(400,'Не удалось зарегистрировать аккаунт. Попробуйте войти или восстановить доступ.');
  const legacy=data.linkLegacy?await getChatGPTUser():null;if(data.linkLegacy&&!legacy)throw new HttpError(401,'Сначала подтвердите прежний аккаунт.');
  const id=legacy?.userId||'email:'+crypto.randomUUID();
  if(await env.DB!.prepare('SELECT id FROM accounts WHERE id=?').bind(id).first())throw new HttpError(409,'Для прежнего аккаунта уже настроен вход по email. Войдите в него.');
  const salt=randomToken();recoveryCode=randomToken();const hash=await passwordHash(data.password,salt);
  const result=await env.DB!.prepare('INSERT OR IGNORE INTO accounts (id,email,password_hash,salt,recovery_hash,created_at) VALUES (?,?,?,?,?,?)').bind(id,email,hash,salt,await digest(recoveryCode),now).run('auth.create_account');
  if(result.meta.changes!==1)throw new HttpError(409,'Аккаунт уже зарегистрирован. Войдите.');
  account={id,email,password_hash:hash,salt,recovery_hash:await digest(recoveryCode),status:'active',management_version:0};
 }else if(data.action==='recover'){
  const valid=equal(await digest(data.recoveryCode||''),account?.recovery_hash||'0'.repeat(64));if(!account||account.status!=='active'||!valid)throw new HttpError(401,'Email или код восстановления неверен.');
  if(data.password.length<12)throw new HttpError(400,'Пароль должен содержать не менее 12 символов.');
  const salt=randomToken();recoveryCode=randomToken();const hash=await passwordHash(data.password,salt);
  const current=account, nextRecoveryHash=await digest(recoveryCode);
  env.DB.writeTransaction(()=>{
    const saved=env.DB.prepare("UPDATE accounts SET password_hash=?,salt=?,recovery_hash=? WHERE id=? AND recovery_hash=? AND management_version=? AND status='active'")
      .bind(hash,salt,nextRecoveryHash,current.id,current.recovery_hash,current.management_version).run();
    if(saved.meta.changes!==1)throw new HttpError(401,'Код уже использован.');
    env.DB.prepare('DELETE FROM sessions WHERE account_id=?').bind(current.id).run();
  });
  account={...current,password_hash:hash,salt,recovery_hash:nextRecoveryHash};
 }else{
  const hash=await passwordHash(data.password,account?.salt||'0'.repeat(64));if(!account||account.status!=='active'||!equal(hash,account.password_hash))throw new HttpError(401,'Неверный email или пароль.');
 }
 const token=randomToken();
 if(!insertCredentialSession(env.DB,account,await digest(token),now+14*86400000))throw new HttpError(401,'Не удалось начать сеанс. Войдите ещё раз.');
 await env.DB!.batch([env.DB!.prepare('DELETE FROM sessions WHERE expires_at<=?').bind(now),env.DB!.prepare('DELETE FROM auth_limits WHERE expires_at<=?').bind(now)]);
 if(data.action==='login')env.DB.writeTransaction(()=>attachPaidGuestOrders(account!.id));
 let verificationSent=false;
 if(data.action==='register') await mailRequest('verify',async () => {
  if(!mailReady(mailConfig())){skipMail('verify',true);return;}
  try{await issueEmail(account!.id,'verify');verificationSent=true}catch(cause){reportSuppressed(cause)}
 });
 if(data.action==='register') void recordServerGoal('registration_complete',metrikaClientId(request.headers.get('cookie')));
 return Response.json({ok:true,verificationSent,...(recoveryCode?{recoveryCode}:{})},{headers:{'Set-Cookie':sessionCookie(token),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
});

export const { PUT, PATCH, DELETE, OPTIONS } = apiDefaults('/api/auth', ['GET', 'POST']);
