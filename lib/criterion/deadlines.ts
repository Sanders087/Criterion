// The absolute dates persisted on order_reviews are authoritative for all
// included services. Changing the date of an appointment never moves this clock.
export const deadlineRule='weekdays-msk-2-v1';
export const deadlineWarningMs=8*60*60*1000;
export type ServiceDeadline={service:'review'|'video'|'consultation';dueAt:number;done:boolean};

export function fulfillmentDueAt(paidAt:number){
  const moscowOffset=3*60*60*1000;
  const local=new Date(paidAt+moscowOffset);
  if(!Number.isSafeInteger(paidAt)||!Number.isFinite(local.getTime()))throw new RangeError('Invalid payment date');
  for(let remaining=2;remaining;){
    local.setUTCDate(local.getUTCDate()+1);
    const weekday=local.getUTCDay();
    if(weekday>=1&&weekday<=5)remaining--;
  }
  return local.getTime()-moscowOffset;
}

export function deadlineState(dueAt:number,now:number) {
  return now>=dueAt?'overdue':dueAt-now<=deadlineWarningMs?'soon':'normal';
}
