import {createHash} from 'node:crypto';
import {sendMail,type MailConfig} from './mail.ts';

export function appointmentLabel(start:number,zone:string){
  return new Intl.DateTimeFormat('ru-RU',{timeZone:zone,day:'2-digit',month:'long',year:'numeric',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZoneName:'shortOffset'}).format(start);
}

export function changeText(previous:number,next:number|null,zone:string){
  const was=appointmentLabel(previous,zone);
  if(next===null)return 'Консультация отменена. Прежнее время — '+was+' ('+zone+'). Можно выбрать новый час в чате. Оплата сохранена.';
  return 'Консультация перенесена. Прежнее время — '+was+'. Новое время — '+appointmentLabel(next,zone)+' ('+zone+').';
}

export type Notice={orderId:string;requestId:string;email:string;previous:number;next:number;zone:string};

const noticeKey=(job:Notice)=>'criterion-consultation-'+job.orderId+'-'+job.requestId;
export function sendNotice(job:Notice,config:MailConfig,transport?:typeof fetch){
  return sendMail(config,job.email,{subject:'Изменилось время консультации в Criterion',
    text:changeText(job.previous,job.next,job.zone)+'\n\nАктуальное время указано в чате заказа. Продолжительность встречи — 60 минут.'},
    noticeKey(job),transport);
}

// The local simulator exercises the same formatter, never the live transport.
export function simulateNotice(job:Notice,transport?:typeof fetch){
  const id=createHash('sha256').update(noticeKey(job)).digest('hex').slice(0,32)
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
  return sendNotice(job,{AUTH_PUBLIC_URL:'https://criterion.test',EMAIL_FROM:'calendar@criterion.test',RESEND_API_KEY:'simulation'},
    transport??(async()=>Response.json({id})));
}

export const retryDelays=[30_000,120_000,600_000,3_600_000,4*3_600_000];
