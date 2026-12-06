'use client';

import {useEffect, useId, useRef, type ReactNode} from 'react';

type Props = {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  pending: boolean;
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
};

export function AdminConfirmation({title, children, confirmLabel, pending, disabled, onCancel, onConfirm}:Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return <dialog ref={dialog} className="staff-confirm" aria-labelledby={titleId}
    onCancel={event => {event.preventDefault(); if (!pending) onCancel();}}>
    <h2 id={titleId}>{title}</h2>
    <form onSubmit={event => {event.preventDefault(); if (!pending && !disabled) onConfirm();}}>
      {children}
      <div className="admin-toolbar">
        <button type="button" className="button secondary" autoFocus disabled={pending} onClick={onCancel}>Назад</button>
        <button type="submit" className="button primary" disabled={pending || disabled}>{pending ? 'Выполняем…' : confirmLabel}</button>
      </div>
    </form>
  </dialog>;
}
