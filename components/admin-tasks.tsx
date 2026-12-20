'use client';
import { useEffect, useRef, useState } from 'react';
import { ArrowDownWideNarrow, ArrowRight, ChevronRight, Clock3, FileSearch, FileText, Layers, ListFilter, RefreshCw, Search } from 'lucide-react';
import { asClientError, requestJson, type ApiError } from '../lib/criterion/client-session';
import type { TaskFilter, TaskPackage, TaskPage, TaskSort, TaskStep, TaskSummary } from '../lib/criterion/admin-tasks';
import { ScheduleManager } from './consultation-schedule';
import { CriterionError } from './criterion-error';
import { OperatorTaskDetail, ReviewDeadline } from './operator-task-detail';
import '../app/operator-queue.css';

const stepLabels: Record<TaskStep, string> = {
  version: 'Ожидает выбора версии',
  submitted: 'Передан на проверку',
  working: 'На проверке',
  signature: 'Выдать подписанный PDF',
  video: 'Выдать видео',
  offer: 'Предложить время',
  reschedule: 'Предложить новое время',
  waiting: 'Ждём ответа клиента',
  scheduled: 'Встреча запланирована',
  finish: 'Подтвердить проведение встречи',
  no_show: 'Неявка · бесплатный перенос',
  manual_review: 'Повторная неявка · требуется решение',
  done: 'Исполнено',
  refund_pending: 'Сверка частичного возврата',
  refunded: 'Оплата возвращена',
};
const dateFormat = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/Moscow',
});
const timeFormat = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow',
});

function requestQueue(stage: TaskFilter, packageId: TaskPackage, sort: TaskSort, q: string, page: number, signal: AbortSignal) {
  if (q) return requestJson<TaskPage>('/api/admin/tasks', {
    method:'POST', cache:'no-store', signal, headers:{'Content-Type':'application/json'},
    body:JSON.stringify({stage,packageId,sort,q,page}),
  }, 'open');
  const params = new URLSearchParams({stage, packageId, sort, page: String(page)});
  return requestJson<TaskPage>('/api/admin/tasks?'+params, {cache:'no-store', signal}, 'open');
}

function TaskRow({task,asOf,open}:{task:TaskSummary;asOf:number;open:()=>void}) {
  const appointment = task.appointment && ['waiting','scheduled','reschedule','finish','no_show','manual_review'].includes(task.step)
    ? new Date(task.appointment) : null;
  return <article className="op-queue-row">
    <div className="op-queue-document">
      <span className="op-queue-file"><FileText size={19} aria-hidden="true"/></span>
      <div><h2>{task.title}</h2><p>{task.email || 'Аккаунт удалён'}</p></div>
    </div>
    <div className="op-queue-package">{task.packageName}</div>
    <div className="op-queue-stage">
      <span className="op-queue-status" data-step={task.step}>
        {task.step==='offer' && task.bookingEnabled ? 'Ожидает записи' : stepLabels[task.step]}
      </span>
      {!!task.unread&&<span className="chat-unread">Новых сообщений · {task.unread}</span>}
      {task.dueAt!=null && !['done','refunded','refund_pending'].includes(task.step) &&
        <ReviewDeadline dueAt={task.dueAt} asOf={asOf} dueSoon={task.dueSoon}/>}
      {appointment && <time dateTime={appointment.toISOString()}>{dateFormat.format(appointment)}, {timeFormat.format(appointment)} МСК</time>}
    </div>
    <div className="op-queue-payment"><span>{task.step==='refund_pending'?'Частичный возврат · оплата ':task.isTest?'Тестовый заказ · подтверждён ':'Оплачен '}</span><time dateTime={new Date(task.paidAt).toISOString()}>{dateFormat.format(task.paidAt)}</time></div>
    <button className="op-queue-open" type="button" data-task-id={task.id}
      aria-label={'Открыть задачу — '+task.title} onClick={open}>
      <ChevronRight size={19} aria-hidden="true"/>
    </button>
  </article>;
}

type ReadResult = {key:string; data?:TaskPage; error?:ApiError};

export function AdminTasks({initialTask}:{initialTask?:string}={}) {
  const [filter, setFilter] = useState<TaskFilter>('active');
  const [packageId,setPackageId] = useState<TaskPackage>('all');
  const [sort,setSort] = useState<TaskSort>('priority');
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<string|null>(initialTask??null);
  const [result, setResult] = useState<ReadResult|null>(null);
  const returnToTask = useRef<string|null>(null);
  const list = useRef<HTMLElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const key = JSON.stringify([filter,packageId,sort,search,page,refresh]);
  const current = result?.key === key ? result : null;

  useEffect(() => {
    const request = new AbortController();
    requestQueue(filter,packageId,sort,search,page,request.signal)
      .then(data => {if (!request.signal.aborted) setResult({key,data});})
      .catch(cause => {if (!request.signal.aborted) setResult({key,error:asClientError(cause,'open')});});
    return () => request.abort();
  }, [filter,packageId,sort,search,page,key]);

  useEffect(() => {
    if (selected || !current || !returnToTask.current) return;
    const rowButton = list.current?.querySelector<HTMLButtonElement>(
      '[data-task-id="'+CSS.escape(returnToTask.current)+'"]'
    );
    (rowButton ?? searchInput.current)?.focus();
    returnToTask.current = null;
  }, [selected,current]);

  if (selected) return <OperatorTaskDetail key={selected} id={selected} refresh={refresh}
    changed={()=>setRefresh(n=>n+1)} close={()=>{returnToTask.current=selected;setSelected(null);}}/>;

  const data = current?.data;
  function reset() {
    setInput('');setSearch('');setFilter('active');setPackageId('all');setSort('priority');setPage(1);
    searchInput.current?.focus();
  }
  return <section ref={list} className="op-queue" aria-label="Очередь исполнения">
    <header className="op-queue-heading">
      <h1>Мои задачи</h1>
      <div className="op-queue-refresh">
        {data && <span><Clock3 size={14} aria-hidden="true"/>Обновлено в {timeFormat.format(data.asOf)} МСК</span>}
        <button type="button" className="button secondary" onClick={()=>setRefresh(n=>n+1)} aria-label="Обновить очередь">
          <RefreshCw size={15} aria-hidden="true"/>Обновить
        </button>
      </div>
    </header>

    {result?.data?.canPublishSlots && <ScheduleManager/>}

    <form className="op-queue-filters" role="search" aria-label="Поиск по очереди" onSubmit={event=>{
      event.preventDefault();setSearch(input.trim());setPage(1);
    }}>
      <label className="op-queue-search">
        <span>Поиск</span><span className="op-queue-field"><Search size={17} aria-hidden="true"/>
          <input ref={searchInput} type="search" placeholder="Название договора, email или номер заказа"
            maxLength={254} value={input} onChange={event=>setInput(event.target.value)}/>
        </span>
      </label>
      <label className="op-queue-filter op-queue-package-filter">
        <span>Пакет</span><span className="op-queue-field"><Layers size={16} aria-hidden="true"/>
          <select value={packageId} onChange={event=>{setPackageId(event.target.value as TaskPackage);setPage(1);}}>
            <option value="all">Все пакеты</option>
            <option value="video">Видеоразбор</option>
            <option value="consultation">Консультация</option>
          </select>
        </span>
      </label>
      <label className="op-queue-filter op-queue-step-filter">
        <span>Этап исполнения</span><span className="op-queue-field"><ListFilter size={16} aria-hidden="true"/>
          <select value={filter} onChange={event=>{setFilter(event.target.value as TaskFilter);setPage(1);}}>
            <option value="active">Все активные</option>
            {Object.entries(stepLabels).map(([v,text])=><option key={v} value={v}>
              {v==='offer' && result?.data?.canPublishSlots ? 'Ожидает записи' : text}
            </option>)}
            <option value="all">Все заказы с услугами</option>
          </select>
        </span>
      </label>
      <label className="op-queue-filter op-queue-sort">
        <span>Сортировка</span><span className="op-queue-field"><ArrowDownWideNarrow size={16} aria-hidden="true"/>
          <select value={sort} onChange={event=>{setSort(event.target.value as TaskSort);setPage(1);}}>
            <option value="priority">Сначала срочные</option>
            <option value="activity">По активности</option>
          </select>
        </span>
      </label>
      <button type="submit" className="button primary op-queue-find">Найти<ArrowRight size={15} aria-hidden="true"/></button>
    </form>

    {!current && <p className="op-queue-message" role="status">Загружаем очередь…</p>}
    {current?.error && <CriterionError error={current.error}/>}
    {data && data.items.length === 0 && <div className="op-queue-empty">
      <FileSearch size={28} aria-hidden="true"/>
      <p role="status">По выбранным условиям задач нет.</p>
      {(search || filter!=='active' || packageId!=='all' || page>1) && <button className="button secondary" type="button" onClick={reset}>Сбросить фильтры</button>}
    </div>}
    {data && data.items.length > 0 && <div className="op-queue-list">
      <div className="op-queue-columns" aria-hidden="true">
        <span>Договор и клиент</span><span>Пакет</span><span>Следующее действие</span><span>Дата оплаты</span>
      </div>
      {data.items.map(task=><TaskRow key={task.id} task={task} asOf={data.asOf} open={()=>setSelected(task.id)}/>)}
    </div>}
    {data && (page>1 || data.hasMore) && <nav className="op-queue-pages" aria-label="Страницы очереди">
      <button className="button secondary" type="button" disabled={page<=1} onClick={()=>setPage(n=>n-1)}>Назад</button>
      <span>Страница {page}</span>
      <button className="button secondary" type="button" disabled={!data.hasMore} onClick={()=>setPage(n=>n+1)}>Далее</button>
    </nav>}
  </section>;
}
