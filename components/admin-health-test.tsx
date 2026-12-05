'use client';

import { useState, type FormEvent } from 'react';
import { systemNames, type CheckReport, type CheckStep, type SystemTest } from '../lib/criterion/admin-health-types';
import { asClientError, requestJson } from '../lib/criterion/client-session';

const statusNames: Record<CheckStep['status'], string> = {
  passed: 'Пройдено', failed: 'Ошибка', skipped: 'Пропущено',
};

export function AdminHealthTest() {
  const [target, setTarget] = useState<SystemTest>('sqlite');
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<CheckReport | null>(null);
  const [error, setError] = useState('');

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

  return <section className="admin-card">
    <h2>Проверить сейчас</h2>
    <form className="admin-toolbar" onSubmit={run}>
      <label>Система<select value={target} disabled={busy} onChange={event => {
        setTarget(event.target.value as SystemTest);
        setReport(null);
        setError('');
      }}>{Object.entries(systemNames).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label>
      <button className="button primary" disabled={busy} type="submit">Тест</button>
    </form>
    {target==='all' && <p>Проверка опросит сервисы и проведёт отдельный тестовый заказ от выбора пакета до просмотра видео. Деньги не спишутся, письма не уйдут.</p>}
    <div role="status">{busy && 'Проверка выполняется…'}{report &&
      <p>Пройдено {report.steps.filter(row => row.status==='passed').length} из {report.steps.length}.
        {report.steps.some(row => row.status==='failed') && ' Есть ошибки.'}
        {report.steps.some(row => row.status==='skipped') && ' Часть шагов пропущена. Причины указаны ниже.'}</p>}</div>
    {error && <p role="alert">{error}</p>}
    {report && <div className="admin-table-wrap"><table className="admin-table">
      <caption>Результаты проверки · {new Date(report.checkedAt).toLocaleTimeString('ru-RU',{timeZone:'Europe/Moscow'})} МСК</caption>
      <thead><tr><th>Шаг</th><th>Результат</th><th>Подробности</th></tr></thead>
      <tbody>{report.steps.map(row => <tr key={row.label}><th scope="row">{row.label}</th><td>{statusNames[row.status]}</td><td>{row.detail}</td></tr>)}</tbody>
    </table></div>}
  </section>;
}
