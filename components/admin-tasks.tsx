'use client';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDownWideNarrow, ArrowRight, ChevronRight, Clock3, FileSearch, FileText, Layers, ListFilter, RefreshCw, Search } from 'lucide-react';
import { asClientError, requestJson, type ApiError } from '../lib/criterion/client-session';
import type { TaskFilter, TaskPackage, TaskPage, TaskSort, TaskStep, TaskSummary } from '../lib/criterion/admin-tasks';
import { deadlineWarningMs } from '../lib/criterion/deadlines';
import { ScheduleManager } from './consultation-schedule';
import { CriterionError } from './criterion-error';
import { OperatorTaskDetail, ReviewDeadline, useDeadlineClock } from './operator-task-detail';
import '../app/operator-queue.css';

const stepLabels: Record<TaskStep, string> = {
  version: 'Ожидает выбора версии',
  submitted: 'Передан на проверку',
  working: 'На проверке',
  rework: 'Ждём правок клиента',
  signature: 'Выдать подписанный PDF',
  video: 'Выдать видео',
  offer: 'Предложить время',
  reschedule: 'Предложить новое время',
  waiting: 'Ждём ответа о встрече',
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
  const awaiting=task.step==='version'&&task.dueAt!==null&&task.dueAt<=asOf;
  return <article className="op-queue-row" data-awaiting-client={awaiting||undefined}>
    <div className="op-queue-document">
      <span className="op-queue-file"><FileText size={19} aria-hidden="true"/></span>
      <div><h2>{task.title}</h2><p>{task.email || 'Аккаунт удалён'}</p></div>
    </div>
    <div className="op-queue-package">{task.packageName}</div>
    <div className="op-queue-stage">
      <span className="op-queue-status" data-step={task.step}>
        {awaiting?'Ждём версию от клиента':task.step==='offer' && task.bookingEnabled ? 'Ожидает записи' : stepLabels[task.step]}
      </span>
      {!!task.unread&&<span className="chat-unread">Новых сообщений · {task.unread}</span>}
      {task.dueAt!=null && !['done','refunded','refund_pending'].includes(task.step) &&
        <ReviewDeadline dueAt={task.dueAt} asOf={asOf}/>}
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

// Keep the same visible task in place if a background refresh changes priority order.
function capturePosition(list:HTMLElement|null) {
  if(!list)return;
  const rows=Array.from(list.querySelectorAll<HTMLButtonElement>('[data-task-id]'));
  const focused=rows.find(button=>button===document.activeElement);
  const anchor=focused??rows.find(button=>button.closest('article')!.getBoundingClientRect().bottom>0);
  if(!anchor)return;
  const top=anchor.closest('article')!.getBoundingClientRect().top;
  if(!focused && (top>=window.innerHeight || rows[0].closest('article')!.getBoundingClientRect().top>=0))return;
  return {anchor,top,focused,index:rows.indexOf(anchor)};
}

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
  const position=useRef<ReturnType<typeof capturePosition>>(undefined);
  const key = JSON.stringify([filter,packageId,sort,search,page,refresh]);
  const current = result?.key === key ? result : null;

  const asOf=useDeadlineClock(selected?undefined:current?.data?.asOf);
  useEffect(() => {
    if(selected)return;
    const controller = new AbortController();
    let pending=false;
    async function update(){
      if(document.hidden||pending||controller.signal.aborted)return;
      pending=true;
      try{
        const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
        const data=await requestQueue(filter,packageId,sort,search,page,signal);
        if(controller.signal.aborted)return;
        position.current=capturePosition(list.current);
        setResult({key,data});
      }catch(cause){
        if(controller.signal.aborted)return;
        const error=asClientError(cause,'open');
        const denied=[401,403,404].includes(error.status);
        setResult(previous=>({key,error,data:!denied&&previous?.key===key?previous.data:undefined}));
        if(denied)controller.abort();
      }finally{pending=false;}
    }
    void update();
    const timer=window.setInterval(update,30000);
    document.addEventListener('visibilitychange',update);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',update);
    };
  }, [selected,filter,packageId,sort,search,page,key]);

  useLayoutEffect(()=>{
    const saved=position.current;
    position.current=undefined;
    if(!saved||!list.current||!current?.data)return;
    const buttons=list.current.querySelectorAll<HTMLButtonElement>('[data-task-id]');
    const next=saved.anchor.isConnected?saved.anchor:buttons[Math.min(saved.index,buttons.length-1)];
    if(saved.focused && document.activeElement===document.body)(next??searchInput.current)?.focus({preventScroll:true});
    const row=next?.closest('article');
    if(row)window.scrollBy({top:row.getBoundingClientRect().top-saved.top,behavior:'instant'});
  },[current]);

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
  function changeFilter(stage:TaskFilter) {
    setFilter(stage);
    setPage(1);
  }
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

    <div className="op-queue-switch" role="group" aria-label="Быстрые фильтры очереди">
      <button type="button" data-stage="active" aria-pressed={filter==='active'}
        onClick={()=>changeFilter('active')}>Активные</button>
      <button type="button" data-stage="awaiting_client" aria-pressed={filter==='awaiting_client'}
        aria-label="Ждём клиента" aria-describedby="awaiting-client-count"
        onClick={()=>changeFilter('awaiting_client')}>
        Ждём клиента <span className="op-queue-count">{data?.awaitingClientCount??'…'}</span>
      </button>
      <span hidden id="awaiting-client-count">Заказов без версии после срока — {data?.awaitingClientCount??'…'}</span>
    </div>

    {(result?.data?.canViewSlots || result?.data?.canPublishSlots) && <ScheduleManager/>}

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
          <select value={filter} onChange={event=>changeFilter(event.target.value as TaskFilter)}>
            <option value="active">Все активные</option>
            <option value="soon">Срок близко</option>
            <option value="overdue">Просрочено</option>
            <option value="awaiting_client">Ждём клиента</option>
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

    {filter==='soon'&&<p className="op-queue-filter-note">До срока исполнения осталось не более {deadlineWarningMs/3600000} ч.</p>}
    {filter==='overdue'&&<p className="op-queue-filter-note">
      Срок прошёл, по заказу остались незавершённые услуги. Заказы без переданной версии находятся в списке «Ждём клиента».
    </p>}
    {filter==='awaiting_client'&&<p className="op-queue-filter-note">
      Срок прошёл, клиент ещё не передал версию договора. После передачи заказ вернётся в активные с исходным сроком.
    </p>}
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
      {data.items.map(task=><TaskRow key={task.id} task={task} asOf={asOf} open={()=>setSelected(task.id)}/>)}
    </div>}
    {data && (page>1 || data.hasMore) && <nav className="op-queue-pages" aria-label="Страницы очереди">
      <button className="button secondary" type="button" disabled={page<=1} onClick={()=>setPage(n=>n-1)}>Назад</button>
      <span>Страница {page}</span>
      <button className="button secondary" type="button" disabled={!data.hasMore} onClick={()=>setPage(n=>n+1)}>Далее</button>
    </nav>}
  </section>;
}
