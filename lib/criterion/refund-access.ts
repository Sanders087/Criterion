import {env} from '../runtime';
import type {ServiceAccess} from './packages';

export const services=['contract','review','video','consultation'] as const;
export type Service=typeof services[number];
export const ruleVersion=1;

// Missing decisions on upgraded partial refunds are deliberately unresolved.
// All aliases and service names come from server-side queries.
export function pausedSql(p='p'){
  return `(${p}.status='PARTIAL_REFUNDED' AND NOT EXISTS(SELECT 1 FROM refund_access ra
    WHERE ra.order_id=${p}.id AND ra.pending=0))`;
}
export function serviceAccessSql(service:Service,p='p'){
  const included={
    contract:'1',
    review:`json_extract(${p}.package_snapshot,'$.signature')=1`,
    video:`json_extract(${p}.package_snapshot,'$.video')=1`,
    consultation:`json_extract(${p}.package_snapshot,'$.consultationMinutes')>0`,
  }[service];
  return `(coalesce((${included}),0) AND (${p}.status='CONFIRMED' OR
    (${p}.status='PARTIAL_REFUNDED' AND EXISTS(SELECT 1 FROM refund_access ra WHERE ra.order_id=${p}.id
      AND ra.pending=0 AND NOT EXISTS(SELECT 1 FROM json_each(ra.revoked) WHERE value='${service}')))))`;
}
export function orderAccess(id:string):ServiceAccess{
  const row=env.DB.prepare(`SELECT ${serviceAccessSql('contract')} AS document,
    ${serviceAccessSql('review')} AS review,${serviceAccessSql('video')} AS video,
    ${serviceAccessSql('consultation')} AS consultation,${pausedSql()} AS pending
    FROM payment_orders p WHERE p.id=?`).bind(id).first();
  return {contract:!!row?.document,review:!!row?.review,video:!!row?.video,
    consultation:!!row?.consultation,pending:!!row?.pending};
}

// Keep the financial billing state for order ownership and reconciliation.
// Evaluate rights separately before disclosing the document and inside writes.
export const allowedDocumentSql=`NOT EXISTS(SELECT 1 FROM payment_orders p WHERE p.document_id=documents.id
  AND p.owner=documents.owner AND p.status IN ('REFUNDED','PARTIAL_REFUNDED')
  AND NOT ${serviceAccessSql('contract')})`;
export function effectiveBilling(row:{id:string;owner:string;billingState:string}){
  if(row.billingState!=='paid')return row.billingState;
  const restricted=env.DB.prepare(`SELECT ${pausedSql()} AS pending FROM payment_orders p
    WHERE p.document_id=? AND p.owner=? AND p.status IN ('REFUNDED','PARTIAL_REFUNDED')
      AND NOT ${serviceAccessSql('contract')} ORDER BY p.status_rank DESC LIMIT 1`).bind(row.id,row.owner).first();
  return restricted?(restricted.pending?'refund_pending':'refunded'):row.billingState;
}
