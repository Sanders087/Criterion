import {deadlineState} from './deadlines.ts';

export const reminderDay=24*60*60*1000;
export type ReminderKind='customer_day'|'customer_soon'|'reviewer_soon'|'reviewer_overdue';
export type CustomerAction='version'|'confirm'|'book'|'rebook';

export function thresholds(paidAt:number,dueAt:number,now:number):ReminderKind[]{
  if(![paidAt,dueAt,now].every(Number.isSafeInteger)||now<paidAt||paidAt>=dueAt)return [];
  // Only the current window matters after a restart. Do not send a backlog of old alerts.
  switch(deadlineState(dueAt,now)){
    case 'overdue':return now<dueAt+reminderDay?['reviewer_overdue']:[];
    case 'soon':return ['reviewer_soon','customer_soon'];
    default:return now>=paidAt+reminderDay?['customer_day']:[];
  }
}

const actions={
  version:'Откройте заказ в «Моих документах», выберите версию договора и отправьте её Андрею на проверку.',
  confirm:'Откройте заказ в «Моих документах» и ответьте на предложение о времени консультации.',
  book:'Откройте чат заказа в «Моих документах» и выберите свободное время консультации.',
  rebook:'Откройте чат заказа в «Моих документах» и выберите новое время консультации. Вам доступен один бесплатный перенос.',
};
const formatter=(timeZone:string)=>new Intl.DateTimeFormat('ru-RU',{
  timeZone,day:'numeric',month:'long',year:'numeric',hour:'2-digit',minute:'2-digit',
});
const moscow=formatter('Europe/Moscow'),bangkok=formatter('Asia/Bangkok');

// Use fixed dates, never a drifting countdown. Retries must render the same message.
export function deadlineNotice(origin:string,kind:ReminderKind,id:string,dueAt:number,action?:CustomerAction){
  const date=moscow.format(dueAt)+' МСК';
  if(kind==='reviewer_soon'||kind==='reviewer_overdue'){
    const subject=kind==='reviewer_soon'?'Приближается срок заказа в Criterion':'Прошёл срок заказа в Criterion';
    const link=new URL('/admin?tab=tasks&task='+encodeURIComponent(id),origin);
    return {subject,text:[
      'В заказе остались незавершённые услуги.',
      'Плановый срок — '+date+' ('+bangkok.format(dueAt)+' по Бангкоку).',
      'Проверьте, на каком этапе заказ и есть ли договорённость с клиентом о другом времени.',
      'Открыть задачу\n'+link.href,
    ].join('\n\n')};
  }
  if(!action)return;
  return {
    subject:kind==='customer_day'?'Нужен ваш ответ в Criterion':'Скоро срок исполнения заказа в Criterion',
    text:[
      actions[action],
      'Плановый срок заказа — '+date+'. Ожидание ответа не сдвигает этот срок.',
      'Войдите по адресу, на который пришло это письмо.\n'+new URL('/documents',origin).href,
    ].join('\n\n'),
  };
}
