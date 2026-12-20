import Link from 'next/link';
import { integrationHealth } from '../lib/server/health';
import { monitoringGauges } from '../lib/monitoring-gauges.mjs';
import { PACKAGES } from '../lib/criterion/packages';
import { activityPage, salesOverview } from '../lib/criterion/admin-overview';
import { AdminHealthTest } from './admin-health-test';
import { systemNames, type SystemTest } from '../lib/criterion/admin-health-types';
import { accountReasonLabels } from './admin-account-labels';

const date = (value:string|number) => new Date(value).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'});
const count = (n:number) => n.toLocaleString('ru-RU');

export function Analytics({days}:{days:number}) {
  const {docs,packages,fulfillment}=salesOverview(days);
  return <section><header className="admin-head"><div><h1>Обзор продаж</h1><p>Договоры и заказы, созданные за выбранный период. Статусы на текущий момент.</p></div>
    <div className="admin-period" aria-label="Период">{[7,30,90].map(n=><Link aria-current={days===n?'true':undefined} href={'/admin?tab=overview&days='+n} key={n}>{n} дней</Link>)}</div></header>
    <div className="admin-stat-grid">{[['Договоров создано',docs.created],['Готов черновик',docs.drafted],['Выбран пакет',docs.selected],['Есть оплаченный доступ',docs.paid]].map(([label,n])=><article key={label}><span>{label}</span><strong>{count(Number(n))}</strong></article>)}</div>
    <section className="admin-card"><h2>Покупки по пакетам</h2><div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Пакет</th><th>Заказов</th><th>Оплачено¹</th><th>Полный возврат</th></tr></thead><tbody>
    {PACKAGES.map(p=>{const row=packages.find(x=>x.id===p.id);return <tr key={p.id}><th>{p.name}</th><td>{row?.orders??0}</td><td>{row?.paid??0}</td><td>{row?.refunded??0}</td></tr>;})}</tbody></table></div><p>¹ Включая заказы с частичным возвратом.</p></section>
    <section className="admin-card"><h2>Исполнение услуг</h2><p>{fulfillment.hours===null?'Пока нет завершённых дополнительных услуг с полной историей.':
    'От подтверждения оплаты до последней выдачи в среднем '+fulfillment.hours.toLocaleString('ru-RU',{maximumFractionDigits:1})+' ч. Завершённых заказов: '+fulfillment.completed+'.'}</p></section></section>;
}
export async function ServiceHealth() {
  const health=await integrationHealth(), gauges=monitoringGauges();
  const names:Record<string,string>=systemNames;
  const direct=process.env.TBANK_TRANSPORT==='direct';
  return <section><header className="admin-head"><div><h1>Состояние сервисов</h1><p>Внешние интеграции показывают результат последних рабочих запросов. Время московское.</p></div><a className="button secondary" href="/admin?tab=health">Обновить</a></header>
    <AdminHealthTest />
    <div className="admin-card admin-table-wrap"><table className="admin-table"><thead><tr><th>Сервис</th><th>Состояние</th><th>Последняя проверка</th></tr></thead><tbody>{Object.entries(health).map(([key,s])=><tr key={key}><th>{names[key]}</th>
    <td>{key==='paymentGateway'&&direct?'Используется прямое соединение':!s.configured?'Не настроен':s.functional===true?'Работает':s.functional===false||s.reachable===false?'Ошибка':'Нет свежих данных'}</td><td>{s.lastCheckedAt?date(s.lastCheckedAt):'—'}</td></tr>)}</tbody></table></div>
    <section className="admin-card"><h2>Хранилище и сверка</h2><dl className="admin-facts"><dt>Последняя успешная резервная копия</dt><dd>{gauges.backup_last_success_timestamp_seconds?date(gauges.backup_last_success_timestamp_seconds*1000):'Нет данных'}</dd>
    <dt>Заказы, ожидающие сверки</dt><dd>{gauges.payment_unresolved_orders??'Нет данных'}</dd><dt>Платёж подтверждён без доступа</dt><dd>{gauges.payment_confirmed_without_access??'Нет данных'}</dd></dl></section></section>;
}
const eventLabels:Record<string,string>={'payment.reconcile_requested':'Запрошена сверка с банком','payment.reconcile_checked':'Сверка с банком завершена','payment.reconcile_failed':'Ошибка сверки с банком','fulfillment.signature_recorded':'Подтверждена прежняя выдача PDF','fulfillment.video_recorded':'Подтверждена прежняя выдача видео','retention.publish':'Сохранены сроки хранения для отчёта','settings.publish':'Опубликованы условия пакетов','role.grant':'Назначена роль','role.revoke':'Отозвана роль','template.publish':'Опубликован шаблон','quality.pii':'Проверка ПДн','quality.generate':'Проверка генерации','fulfillment.signature':'Выдан PDF','fulfillment.video':'Выдано видео','fulfillment.offer':'Предложено время','fulfillment.accept':'Подтверждена встреча','fulfillment.complete':'Консультация завершена'};
Object.assign(eventLabels, {
  'delivery.hold':'Доставка документов приостановлена',
  'delivery.resume':'Доставка документов возобновлена',
  'delivery.correct':'Исправлен адрес доставки',
  'delivery.retry_contract':'Запрошен повтор отправки Word',
  'delivery.retry_issue':'Запрошен повтор отправки комплекта',
  'delivery.dismiss_contract':'Подтверждён приём Word почтовым сервисом',
  'delivery.dismiss_issue':'Подтверждён приём комплекта почтовым сервисом',
  'account.block':'Вход в аккаунт заблокирован',
  'account.unblock':'Вход в аккаунт разрешён',
  'account.archive':'Аккаунт помещён в архив',
  'account.restore':'Аккаунт восстановлен из архива',
  'account.revokeSessions':'Завершены все сеансы аккаунта',
  'account.delete':'Аккаунт удалён',
  'payment.close_or_refund_requested':'Запрошено закрытие платежа в банке',
  'payment.refund_requested':'Запрошен полный возврат',
  'payment.refund_access':'Обновлён доступ после частичного возврата',
  'refund_review':'Права приостановлены до сверки',
  'refund_allocated':'Услуги после возврата определены',
  'refund':'Подтверждён полный возврат',
  'payment.command_unconfirmed':'Банк уточняет результат операции',
  'payment.command_declined':'Банк отклонил запрос',
  'payment.command_completed':'Банк подтвердил операцию',
  'health.test':'Запущена проверка сервисов',
  'test_order.created':'Создан тестовый заказ',
  'test_order.confirmed':'Подтверждена тестовая оплата',
  'test_order.canceled':'Отменена тестовая оплата',
});
export function AdminActivity({page}:{page:number}) {
  const rows=activityPage(page);
  return <section><header className="admin-head"><h1>Журнал действий</h1></header>{rows.length===0?<p>На этой странице пока нет действий.</p>:<div className="admin-card admin-table-wrap"><table className="admin-table"><thead><tr><th>Время, МСК</th><th>Действие</th><th>Кто выполнил, ID</th><th>Объект</th></tr></thead><tbody>{rows.slice(0,25).map((row,i)=><tr key={i}><td>{date(row.createdAt)}</td>
    <td>{eventLabels[row.action]??row.action}{row.reasonCode&&Object.hasOwn(accountReasonLabels,row.reasonCode)&&
      <small>Основание: {accountReasonLabels[row.reasonCode as keyof typeof accountReasonLabels]}</small>}</td>
    <td>{row.actor}</td><td>{row.action==='health.test' && Object.hasOwn(systemNames,row.target) ? systemNames[row.target as SystemTest] : row.target}</td></tr>)}</tbody></table></div>}
  <nav className="admin-pagination" aria-label="Страницы журнала">{page>1&&<Link href={'/admin?tab=history&page='+(page-1)}>Назад</Link>}<span>Страница {page}</span>{rows.length>25&&<Link href={'/admin?tab=history&page='+(page+1)}>Далее</Link>}</nav></section>;
}
