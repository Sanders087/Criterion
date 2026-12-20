import { createHash } from 'node:crypto';
import { isProbeDatabase } from '../../db/sqlite.mjs';
import { reviewMarkStatus } from './review-mark';
import { env } from '../runtime';
import { HttpError } from './server';
import { hasFulfillmentOperator, recordAdminAction } from './admin-access';
import { PACKAGES, packageContents, type PackageAvailability, type PackageId } from './packages';

export type SalesSettings = {version:number;videoEnabled:boolean;consultationEnabled:boolean;
  signatureTerms:string;videoTerms:string;consultationTerms:string};
type Stored = {version:number;video_enabled:number;consultation_enabled:number;
  signature_terms:string;video_terms:string;consultation_terms:string};

export function salesSettings(): SalesSettings {
  const row=env.DB.prepare('SELECT * FROM package_settings WHERE id=1').first<Stored>();
  if (row) return {version:row.version,videoEnabled:Boolean(row.video_enabled),consultationEnabled:Boolean(row.consultation_enabled),
    signatureTerms:row.signature_terms,videoTerms:row.video_terms,consultationTerms:row.consultation_terms};
  const enabled=env.CRITERION_SERVICES_ENABLED==='true';
  return {version:0,videoEnabled:enabled,consultationEnabled:enabled,
    signatureTerms:env.CRITERION_SIGNATURE_TERMS?.trim()||'',videoTerms:env.CRITERION_VIDEO_TERMS?.trim()||'',
    consultationTerms:env.CRITERION_CONSULTATION_TERMS?.trim()||''};
}

export function offerKeyFor(p:{id:PackageId;name:string;amount:number;signature:boolean;video:boolean;consultationMinutes:number;contents?:string[]},terms:string[]) {
  return createHash('sha256').update(JSON.stringify([p.id,p.name,p.amount,p.signature,p.video,p.consultationMinutes,p.contents??packageContents(p),terms])).digest('hex');
}

function offersFor(settings:SalesSettings, canIssue:boolean):PackageAvailability {
  const base='Договор доступен в личном кабинете после подтверждения оплаты банком.';
  const signature=settings.signatureTerms;
  function offer(id:PackageId,enabled:boolean,extra:string[]) {
    const terms=[base,...extra.filter(Boolean)];
    const p=PACKAGES.find(p=>p.id===id)!;
    const offerKey=offerKeyFor(p,terms);
    return {available:enabled,terms,offerKey};
  }
  return {
    contract:offer('contract',true,[]),
    video:offer('video',Boolean(canIssue && settings.videoEnabled && signature && settings.videoTerms),[signature,settings.videoTerms]),
    consultation:offer('consultation',Boolean(canIssue && settings.consultationEnabled && signature && settings.consultationTerms),[signature,settings.consultationTerms]),
  };
}

export function salesConfiguration() {
  const settings=salesSettings(),hasOperator=hasFulfillmentOperator();
  // Only the internal health probe operates on a separate temporary database.
  const markStatus=reviewMarkStatus(isProbeDatabase());
  return {settings,hasOperator,markStatus,availability:offersFor(settings,hasOperator&&markStatus==='ready')};
}
export function publishSales(actor:string, incoming:SalesSettings) {
  const db=env.DB;
  const published=db.writeTransaction(() => {
    const existing=salesSettings();
    if (existing.version!==incoming.version) return false;
    const markStatus=reviewMarkStatus(isProbeDatabase());
    if((incoming.videoEnabled||incoming.consultationEnabled)&&markStatus!=='ready')
      return new HttpError(400,'Для продажи дополнительных пакетов настройте изображение печати и подписи на сервере.');
    const available=offersFor(incoming,hasFulfillmentOperator()&&markStatus==='ready');
    if ((incoming.videoEnabled && !available.video.available) || (incoming.consultationEnabled && !available.consultation.available))
      return new HttpError(400,'Для включения пакета укажите все условия и назначьте сотрудника с правом исполнения.');
    const revision=existing.version+1;
    db.prepare(`INSERT INTO package_settings (id,version,video_enabled,consultation_enabled,signature_terms,video_terms,consultation_terms)
      VALUES (1,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,video_enabled=excluded.video_enabled,
      consultation_enabled=excluded.consultation_enabled,signature_terms=excluded.signature_terms,
      video_terms=excluded.video_terms,consultation_terms=excluded.consultation_terms`)
      .bind(revision,Number(incoming.videoEnabled),Number(incoming.consultationEnabled),
        incoming.signatureTerms,incoming.videoTerms,incoming.consultationTerms).run();
    recordAdminAction(actor,'settings.publish',String(revision));
    return true;
  });
  if (published instanceof HttpError) throw published;
  if (!published) throw new HttpError(409,'Условия уже изменились. Обновите их и проверьте новую версию.');
  return salesConfiguration();
}
