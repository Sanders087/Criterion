export type Participant = 'customer'|'reviewer';
export type ChatEvent='submitted'|'working'|'issue'|'correction'|'signature'|'video'|'offer'|'booked'|'no_show'|'manual_review'|'rescheduled'|'cancelled'|'booking_pending'|'accept'|'complete'|'refund_review'|'refund_allocated'|'refund';
export type ChatItem={
  seq:number; author:Participant|'system'; kind:ChatEvent|'text'|'file'; text:string; at:number;
  issueNumber?:number;
  videoExpired?:boolean;
  video?:{id:string;durationMs:number;expiresAt:number};
  file?:{id:string; name:string; size:number};
};
export type ChatPage={
  updatedOrder?:import('./packages').ServiceOrder;
  items:ChatItem[]; hasMore:boolean; unread:number; readThrough:number;
  status:'submitted'|'working'|'issued'|'complete'|'refunded';
};
