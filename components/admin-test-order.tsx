'use client';

import {useRef, useState} from 'react';
import {asClientError, requestJson, type ApiError} from '../lib/criterion/client-session';
import {PACKAGES, type PackageId} from '../lib/criterion/packages';
import {CriterionError} from './criterion-error';

export function AdminTestOrder({onCreated}:{onCreated:(id:string)=>void}) {
  const [packageId,setPackageId]=useState<PackageId>('video');
  const [ownerId,setOwnerId]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState<ApiError|null>(null);
  const attempt=useRef<{input:string;requestId:string}|null>(null);
  const submitting=useRef(false);

  async function create(event:React.FormEvent) {
    event.preventDefault();
    if(submitting.current)return;
    submitting.current=true;
    setBusy(true);setError(null);
    try {
      const owner=ownerId.trim();
      const input=JSON.stringify([packageId,owner]);
      if(attempt.current?.input!==input)attempt.current={input,requestId:crypto.randomUUID()};
      const result=await requestJson<{orderId:string}>('/api/admin/test-orders',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({packageId,requestId:attempt.current.requestId,...(owner?{ownerId:owner}:{})}),
      },'create');
      attempt.current=null;
      onCreated(result.orderId);
    } catch (cause) {
      setError(asClientError(cause,'create'));
    } finally {submitting.current=false;setBusy(false);}
  }

  return <details className="admin-card">
    <summary>Создать тестовый заказ</summary>
    <p>В личном кабинете появится отдельный договор с вымышленными условиями. Клиент сможет сменить пакет, подтвердить тестовую оплату или отменить её. Списаний не будет.</p>
    <form className="admin-toolbar" onSubmit={create}>
      <label>Пакет<select value={packageId} onChange={event=>setPackageId(event.target.value as PackageId)} disabled={busy}>
        {PACKAGES.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>
      <label>ID клиента (по умолчанию ваш аккаунт)
        <input value={ownerId} onChange={event=>setOwnerId(event.target.value)} maxLength={160} disabled={busy}/>
      </label>
      <button className="button primary" disabled={busy}>{busy?'Создаём…':'Создать заказ'}</button>
    </form>
    {error&&<CriterionError error={error}/>}
  </details>;
}
