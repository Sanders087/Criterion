import {env} from '../runtime';
import {queueChatMail} from './chat-mail';
import {calendarHash} from './calendar-client';
import type {ChatEvent,Participant} from './chat-types';

export function nextMessage(id:string) {
  return env.DB.prepare('SELECT coalesce(max(seq),0)+1 AS n FROM order_messages WHERE order_id=?')
    .bind(id).first<{n:number}>()!.n;
}

// Called inside the same write transaction as the business event.
export function chatEvent(id:string,kind:ChatEvent,at:number,issueNumber?:number,videoId?:string,details?:string) {
  const review=env.DB.prepare("SELECT version_number FROM order_reviews WHERE order_id=? AND state<>'waiting'")
    .bind(id).first<{version_number:number}>();
  if(!review)return;
  const labels:Record<ChatEvent,string>={
    submitted:'Версия '+review.version_number+' передана Андрею',
    working:'Андрей начал проверку договора',
    correction:'Андрей исправляет свою ошибку. Прежний комплект остаётся доступен.',
    issue:'Комплект №'+issueNumber+' готов. Скачайте проверенный договор.',
    signature:'Подписанный PDF доступен в результатах заказа',
    video:videoId?'Андрей отправил видеоразбор':'Видеоразбор доступен в результатах заказа',
    offer:'Андрей предложил время консультации. Проверьте расписание в заказе.',
    no_show:'Андрей отметил неявку. Вы можете один раз бесплатно выбрать новое время в чате.',
    manual_review:'Повторная неявка. Обсудите дальнейшие действия с Андреем в чате. Заказ остаётся открытым.',
    rescheduled:details??'Консультация перенесена.',
    cancelled:details??'Консультация отменена.',
    booked:details??'Учебная запись подтверждена. Время указано в карточке консультации.',
    booking_pending:details??'Время зарезервировано. Подтверждение календаря пока не получено.',
    accept:'Время консультации согласовано',
    complete:'Консультация состоялась',
    refund_review:'Банк подтвердил частичный возврат. Платные результаты временно недоступны до сверки. Переписка сохранена.',
    refund_allocated:details??'Сверка частичного возврата завершена.',
    refund:'Оплата возвращена. Доступ к файлам закрыт, переписка сохранена.',
  };
  const seq=nextMessage(id);
  env.DB.prepare("INSERT INTO order_messages(order_id,seq,author,kind,text,created_at,issue_number,video_id) VALUES(?,?,'system',?,?,?,?,?)")
    .bind(id,seq,kind,labels[kind],at,issueNumber??null,videoId??null).run();
  if(kind==='booking_pending'&&calendarHash())queueChatMail(id,seq,at);
  return seq;
}

export function unreadSql(side:Participant){
  const peer=side==='reviewer'?'customer':'reviewer';
  return `(SELECT count(*) FROM order_messages m WHERE m.order_id=p.id AND m.author='${peer}'
    AND m.seq>coalesce((SELECT read_through FROM order_chat_reads WHERE order_id=p.id AND participant='${side}'),0))`;
}
