import type {ServiceAccess,ServiceOrder} from '../lib/criterion/packages';

// Older confirmed orders can lack per-service flags. A partially refunded
// order must always have an explicit decision before any result is shown.
export function resultAccess(order:ServiceOrder):ServiceAccess{
  const paid=order.paid&&order.paymentStatus!=='REFUNDED';
  const pending=paid&&(order.access?.pending??order.paymentStatus==='PARTIAL_REFUNDED');
  if(!paid||pending)return {pending,contract:false,review:false,video:false,consultation:false};
  return order.access??{pending:false,contract:true,review:order.snapshot.signature,
    video:order.snapshot.video,consultation:order.snapshot.consultationMinutes>0};
}

export function accessKey(order:ServiceOrder){
  const access=resultAccess(order);
  return [order.id,order.paymentStatus,access.pending,access.contract,access.review,
    access.video,access.consultation].join(':');
}
