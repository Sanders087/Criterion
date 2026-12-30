import {packageById,type PackageId} from './packages.ts';
import type { Contract } from './domain.ts';

export const CONTRACT_PRICE = 19900;
export const INCLUDED_AI_OPERATIONS = 2;
export type Billing = {
  state:string; locked:boolean; price:number; aiRemaining:number|null; checkRequired?:boolean;
  deliveryHeld?:boolean;
  activePayment?: {orderId?:string;deliveryEmail?:string;packageId:PackageId; name:string; url:string|null;
    canCancel?:boolean;cancelPending?:boolean};
  testOrder?: {id:string; status:string; packageId:PackageId};
};
export type BillingRow = {body:string; revision:number; billingState:string; aiOperationsUsed:number;selectedPackage?:string|null};
export function hasAccess(state:string){return state==='paid'||state==='legacy'}
export function presentContract(row:BillingRow):Contract {
  const doc:Contract={...JSON.parse(row.body),revision:row.revision,selectedPackage:row.selectedPackage as PackageId|null};
  // Payment and fulfillment information is derived from the order tables.
  delete doc.order;
  const locked=!hasAccess(row.billingState)&&doc.sections.length>0;
  doc.billing={state:row.billingState,locked,price:packageById(row.selectedPackage)?.amount||CONTRACT_PRICE,aiRemaining:row.billingState==='legacy'?null:Math.max(0,INCLUDED_AI_OPERATIONS-row.aiOperationsUsed)};
  if(row.billingState==='refunded'||row.billingState==='refund_pending'){
    // Dates and numbers alone allow selecting a version for a remaining
    // service. The contract, history text and interview stay on the server.
    return {...doc,pendingRevision:undefined,order:undefined,context:'',facts:{},messages:[],sections:[],
      versions:row.billingState==='refunded'?(doc.versions?.length?doc.versions:[{number:1,at:doc.updatedAt}]).map(v=>({number:v.number,at:v.at,label:'',sections:[],issues:[]})):[],
      issues:[],materialsSnapshot:undefined,reviewedAt:undefined,billing:{...doc.billing,aiRemaining:0,locked:true}};
  }
  if(!locked){
    // Full-draft issues apply only after accepting the entire suggestion.
    if(doc.pendingRevision)delete doc.pendingRevision.issues;
    return doc;
  }
  delete doc.pendingRevision;
  // No generated text, historic text, review excerpts or material copies reach the browser.
  return {...doc,sections:doc.sections.map(s=>({id:s.id,title:s.title,content:''})),issues:[],versions:[],materialsSnapshot:undefined,reviewedAt:undefined};
}
