'use client';

import { useState, type FormEvent } from 'react';
import { CalendarCheck2, CheckCircle2, CircleAlert, CircleMinus, Clock } from 'lucide-react';
import { systemNames, type CheckReport, type CheckStep, type SystemTest } from '../lib/criterion/admin-health-types';
import { asClientError, requestJson } from '../lib/criterion/client-session';

const statusNames: Record<CheckStep['status'], string> = {
  passed: 'Пройдено', failed: 'Ошибка', skipped: 'Пропущено', scheduled: 'Запланировано',
};
const statusIcons = {passed:CheckCircle2, failed:CircleAlert, skipped:CircleMinus, scheduled:Clock};

function calendarTime(at:number, timeZone:string, seconds=false) {
  return new Date(at).toLocaleString('ru-RU',{timeZone,day:'numeric',month:'long',hour:'2-digit',
    minute:'2-digit',second:seconds?'2-digit':undefined});
}

export function AdminHealthTest() {
  const [target, setTarget] = useState<SystemTest>('sqlite');
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<CheckReport | null>(null);
  const [error, setError] = useState('');
  const calendar=target==='googleCalendar'||target==='all';
  const preview=report?.steps.find(row=>row.calendarPreview)?.calendarPreview;

  async function run(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setReport(null);
    setError('');
    try {
      setReport(await requestJson<CheckReport>('/api/admin/health/test', {
        method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({target}),
      }, 'ui'));
    } catch (cause) {
      setError(asClientError(cause, 'ui').message);
    } finally {
      setBusy(false);
    }
  }

  return <section className="admin-card health-check">
    <h2>Проверить сейчас</h2>
    <form className="admin-toolbar" onSubmit={run}>
      <label>Система<select value={target} disabled={busy} onChange={event => {
        setTarget(event.target.value as SystemTest);
        setReport(null);
        setError('');
      }}>{Object.entries(systemNames).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label>
      <button className="button primary" disabled={busy} type="submit">Тест</button>
    </form>
    {target==='all' && <p>Проверим сервисы и пройдём путь от выбора пакета до просмотра видео на отдельном тестовом заказе. Деньги не спишутся, письма не уйдут.</p>}
    {calendar&&<aside className="health-calendar-note">
      <CalendarCheck2 aria-hidden="true" size={20}/>
      {preview ? <div>
        <strong>«Проверка Criterion» в Google Календаре</strong>
        <p>Встреча в Бангкоке — {calendarTime(preview.startAt,'Asia/Bangkok')}. В Москве — {calendarTime(preview.startAt,'Europe/Moscow')}.</p>
        <p>Откройте событие и проверьте ссылку Meet. Удаление запланировано на {calendarTime(preview.deleteAt,'Europe/Moscow',true)} МСК.</p>
      </div> : <p>Если Google подключён, после успешного теста встреча «Проверка Criterion» останется в календаре на 5 минут. Откройте её и проверьте ссылку Meet. Время останется свободным, приглашения не отправятся.</p>}
    </aside>}
    <div role="status">{busy && (calendar?'Проверяем подключение и временную встречу…':'Проверка выполняется…')}{report &&
      <p>Пройдено {report.steps.filter(row => row.status==='passed').length} из {report.steps.length}.
        {preview && ' Удаление тестовой встречи запланировано.'}
        {report.steps.some(row => row.status==='failed') && ' Есть ошибки.'}
        {report.steps.some(row => row.status==='skipped') && ' Часть шагов пропущена. Причины указаны ниже.'}</p>}</div>
    {error && <p role="alert">{error}</p>}
    {report && <div className="admin-table-wrap"><table className="admin-table health-results">
      <caption>Результаты проверки · {new Date(report.checkedAt).toLocaleTimeString('ru-RU',{timeZone:'Europe/Moscow'})} МСК</caption>
      <thead><tr><th>Шаг</th><th>Результат</th><th>Подробности</th></tr></thead>
      <tbody>{report.steps.map(row => {
        const Icon=statusIcons[row.status];
        return <tr key={row.label}><th scope="row">{row.label}</th>
          <td><span className="health-outcome" data-status={row.status}><Icon aria-hidden="true" size={15}/>{statusNames[row.status]}</span></td>
          <td>{row.detail}</td></tr>;
      })}</tbody>
    </table></div>}
    {report?.reviewerReady===false&&<p className="health-reviewer-note">
      Чтобы открыть запись для клиентов, укажите в CRITERION_REVIEWER_ID полный ID исполнителя с подтверждённой почтой.
      Проверьте права в разделе <a href="/admin?tab=settings">«Пакеты и команда»</a>.
    </p>}
  </section>;
}
