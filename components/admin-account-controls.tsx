'use client';

import {useEffect, useRef, useState} from 'react';
import {asClientError, requestJson, type ApiError} from '../lib/criterion/client-session';
import type {managedAccount} from '../lib/criterion/admin-accounts';
import {AdminConfirmation} from './admin-confirmation';
import {accountReasonLabels} from './admin-account-labels';
import {CriterionError} from './criterion-error';

const actions = {
  block: ['Заблокировать вход', 'Все сеансы завершатся. Доступ можно вернуть действием «Разблокировать вход».'],
  unblock: ['Разблокировать вход', 'Пользователь снова сможет войти со своими учётными данными.'],
  revokeSessions: ['Завершить все сеансы', 'Пользователю потребуется заново войти на каждом устройстве.'],
  archive: ['Архивировать аккаунт', 'Вход закроется, назначенные роли поддержки и исполнения будут сняты. Документы и история заказов сохранятся.'],
  restore: ['Восстановить из архива', 'Пользователь снова сможет войти. При необходимости назначьте ему рабочую роль заново.'],
  delete: ['Удалить аккаунт навсегда', 'Учётная запись будет удалена без возможности восстановления.'],
} as const;
type Action = keyof typeof actions;
type Details = ReturnType<typeof managedAccount>;
const statuses = {active:'Действует', blocked:'Вход заблокирован', archived:'В архиве'};

export function AdminAccountControls({id, self, onDeleted}:{id:string; self:boolean; onDeleted:()=>void}) {
  const url = '/api/admin/users/' + encodeURIComponent(id);
  const [detail, setDetail] = useState<Details|null>(null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<ApiError|null>(null);
  const [notice, setNotice] = useState('');
  const [choice, setChoice] = useState<Action|null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    requestJson<{account:Details}>(url, {cache:'no-store', signal:controller.signal}, 'open')
      .then(({account}) => {if (!controller.signal.aborted) setDetail(account);})
      .catch(cause => {if (!controller.signal.aborted) setError(asClientError(cause, 'open'));});
    return () => controller.abort();
  }, [url, revision]);

  async function submit() {
    if (!detail || !choice || !reason || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    setNotice('');
    try {
      const result = await requestJson<{account:Details|null; deleted?:true}>(url, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:choice, expectedVersion:detail.version, reason}),
      }, 'save');
      if (result.deleted) {onDeleted(); return;}
      setDetail(result.account);
      setNotice(choice === 'revokeSessions' ? 'Все сеансы пользователя завершены.' : 'Состояние аккаунта обновлено.');
    } catch (cause) {
      setError(asClientError(cause, 'save'));
      setDetail(null);
      setRevision(value => value + 1);
    } finally {
      setChoice(null);
      sending.current = false;
      setBusy(false);
    }
  }
  return <section className="staff-card" aria-label="Управление аккаунтом">
    <h3>Управление аккаунтом</h3>
    {error && <CriterionError error={error}/>}
    {notice && <p role="status">{notice}</p>}
    {!detail && (error ? <button type="button" className="button secondary" onClick={()=>{setError(null);setRevision(n=>n+1);}}>Обновить аккаунт</button> : <p role="status">Загружаем состояние аккаунта…</p>)}
    {detail && <>
      <dl className="admin-facts">
        <dt>Состояние</dt><dd>{statuses[detail.status]}</dd>
        <dt>Активных сеансов</dt><dd>{detail.activeSessions}</dd>
        <dt>Документов</dt><dd>{detail.documentCount}</dd>
        <dt>Заказов</dt><dd>{detail.orderCount}</dd>
      </dl>
      {detail.allowedActions.length ? <div className="admin-toolbar">{detail.allowedActions.map(action =>
        <button key={action} type="button" className="button secondary" disabled={busy}
          onClick={()=>{setChoice(action);setReason('');setNotice('');}}>{actions[action][0]}</button>)}</div>
        : <p>{self?'Вы открыли собственный аккаунт. Управление доступом к нему из этой карточки ограничено.':
          'Аккаунт защищён ролью администратора или назначением в конфигурации сервера.'}</p>}
      {detail.status==='archived' && (detail.orderCount>0 || detail.documentCount>0 || detail.hasMaterials) &&
        <p>Для полного удаления аккаунт должен быть пустым. В архиве сохранены документы, личные материалы или история покупок.</p>}
    </>}
    {detail && choice && <AdminConfirmation title={actions[choice][0]} confirmLabel={actions[choice][0]} pending={busy}
      disabled={!reason} onCancel={()=>setChoice(null)} onConfirm={submit}>
      <p><strong>{detail.email}</strong></p><p>{actions[choice][1]}</p>
      <label className="staff-field">Основание<select required value={reason} disabled={busy} onChange={event=>setReason(event.target.value)}>
        <option value="">Выберите основание</option>
        {Object.entries(accountReasonLabels).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select></label>
    </AdminConfirmation>}
  </section>;
}
