'use client';

import {useState} from 'react';
import {CalendarCheck, Check, Plus, RotateCcw, Trash2, X} from 'lucide-react';
import {bangkokDate,dayMs,intervalStarts,weeklyValid,validException,
  type BatchItem,type SchedulePlan,type WeeklyRange} from '../lib/criterion/availability';
import './schedule-planner.css';

type Schedule = {
  now:number; plan:SchedulePlan; batch?:BatchItem[];
  google?:{unavailable:boolean};
};
type Props = {
  data:Schedule|null; saving:boolean; weekly:boolean;
  save:(body:object)=>Promise<Schedule|undefined>;
  onNotice:(message:string)=>void;
};
type Period = {from:string;to:string;days:number[]};
type Preview = {items:BatchItem[];requestId:string};

const weekdays = ['Понедельник','Вторник','Среда','Четверг','Пятница','Суббота','Воскресенье'];
const shortWeekdays = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
const shortDay = new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Bangkok',day:'numeric',month:'short'});
const longDay = new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Bangkok',weekday:'long',day:'numeric',month:'long'});
const closedDay = new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Bangkok',day:'numeric',month:'short',year:'numeric'});
const clock = new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Bangkok',hour:'2-digit',minute:'2-digit'});
const reasons:Record<BatchItem['state'],string> = {
  available:'Откроется', published:'Уже в расписании', busy:'Занято', outside:'Вне срока записи',
  overlap:'Пересечение', added:'Добавлено', closed:'Закрыто', withdrawn:'Снимется с публикации',
};

export function ScheduleSummary({plan}:{plan:Pick<SchedulePlan,'weekly'|'closedDates'>}) {
  return <div className="calendar-summary">
    <p className="calendar-hint"><strong>Только просмотр.</strong> Изменить расписание может назначенный исполнитель.</p>
    <section>
      <strong>Недельный график</strong>
      {plan.weekly.length?<dl>{weekdays.map((day,index)=>{
        const hours=plan.weekly.filter(row=>row.day===index+1).map(row=>row.from+'–'+row.to).sort();
        return hours.length?<div key={day}><dt>{day}</dt><dd>{hours.join(', ')}</dd></div>:null;
      })}</dl>:<p className="calendar-hint">Регулярные часы не заданы.</p>}
    </section>
    <section>
      <strong>Дни без записи</strong>
      {plan.closedDates.length?<div className="calendar-exceptions">{plan.closedDates.map(date=>
        <time key={date} dateTime={date}>{closedDay.format(new Date(date+'T00:00:00+07:00'))}</time>
      )}</div>:<p className="calendar-hint">Исключений нет.</p>}
    </section>
  </div>;
}

function newPeriod():Period {return {from:'10:00',to:'13:00',days:[]};}
function groupPeriods(ranges:WeeklyRange[]) {
  const groups:Period[]=[];
  for(const {day,from,to} of ranges){
    const same=groups.find(row=>row.from===from&&row.to===to);
    if(same)same.days.push(day);
    else groups.push({from,to,days:[day]});
  }
  return groups;
}
function toggle<T>(values:T[],value:T) {
  return values.includes(value)?values.filter(item=>item!==value):[...values,value];
}

function DatePicker({now,selected,closed,pick}:{
  now:number;selected:string[];closed:string[];pick:(dates:string[])=>void;
}) {
  const dates=Array.from({length:14},(_,index)=>{
    const at=now+dayMs*(index+1);
    const date=bangkokDate(at);
    const weekday=(new Date(date+'T00:00Z').getUTCDay()+6)%7;
    return {at,date,weekday,disabled:closed.includes(date)};
  });
  return <section className="planner-fields">
    <div className="planner-heading">
      <strong>Даты для записи</strong>
      <button type="button" className="planner-link"
        onClick={()=>pick(dates.filter(d=>!d.disabled&&d.weekday<5).map(d=>d.date))}>Все будни</button>
      <button type="button" className="planner-link" disabled={!selected.length} onClick={()=>pick([])}>Сбросить</button>
    </div>
    <div className="planner-dates" role="group" aria-label="Доступные даты по Бангкоку">
      {dates.map(({date,weekday,at,disabled})=>
        <button type="button" key={date} data-date={date} aria-pressed={selected.includes(date)} disabled={disabled}
          aria-label={longDay.format(at)+(disabled?' · выходной по графику':'')} onClick={()=>pick(toggle(selected,date))}>
          <span>{shortWeekdays[weekday]}</span>
          <strong>{shortDay.format(at).replace('.','')}</strong>
        </button>)}
    </div>
    {dates.some(d=>d.disabled)&&<p className="calendar-hint">Выходные из графика недоступны. Измените их в разделе «По неделям».</p>}
  </section>;
}

function ClosedDates({now,dates,update}:{now:number;dates:string[];update:(list:string[])=>void}) {
  const [value,setValue]=useState('');
  const min=bangkokDate(now),max=bangkokDate(now+365*dayMs);
  return <section className="planner-fields">
    <strong>Дни без записи</strong>
    <p className="calendar-hint">В эти дни закроется и разовая запись. Назначенные встречи сохранятся.</p>
    <div className="planner-add-date">
      <input type="date" aria-label="День без записи" min={min} max={max} value={value}
        onChange={event=>setValue(event.target.value)}/>
      <button type="button" className="button secondary" disabled={!validException(value,now)||dates.includes(value)}
        onClick={()=>{update([...dates,value].sort());setValue('');}}>Добавить дату</button>
    </div>
    {!!dates.length&&<div className="planner-chips">
      {dates.map(date=><button type="button" key={date} className="planner-chip"
        aria-label={'Убрать выходной '+date} onClick={()=>update(toggle(dates,date))}>
        {closedDay.format(new Date(date+'T00:00Z'))}
        <X size={15} aria-hidden="true"/>
      </button>)}
    </div>}
  </section>;
}

function TimeRow({row,index,weekly,today,remove,edit}:{
  row:Period;index:number;weekly:boolean;today:string;remove?:()=>void;edit:(next:Period)=>void;
}) {
  const starts=intervalStarts(today,row.from,row.to);
  return <div className="planner-period" role="group" aria-label={'Интервал '+(index+1)}>
    <div className="planner-times">
      <label>С<input type="time" value={row.from} aria-label={'Начало интервала '+(index+1)}
        onChange={event=>edit({...row,from:event.target.value})}/></label>
      <label>До<input type="time" value={row.to==='24:00'?'00:00':row.to} aria-label={'Конец интервала '+(index+1)}
        onChange={event=>edit({...row,to:event.target.value==='00:00'?'24:00':event.target.value})}/></label>
      {remove&&<button type="button" className="calendar-refresh" aria-label={'Убрать интервал '+(index+1)}
        onClick={remove}><Trash2 size={17} aria-hidden="true"/></button>}
    </div>
    {weekly&&<div className="planner-week" role="group" aria-label="Дни недели">
      {weekdays.map((name,i)=><button type="button" key={name}
        aria-label={name} aria-pressed={row.days.includes(i+1)} onClick={()=>edit({...row,days:toggle(row.days,i+1)})}>
        {shortWeekdays[i]}
      </button>)}
    </div>}
    <p className="calendar-hint">{!starts.length?'Нужен интервал от 60 минут в пределах одного дня.':
      'Начало консультаций — '+starts.map(start=>clock.format(start)).join(', ')+'.'}</p>
  </div>;
}

function PreviewList({items}:{items:BatchItem[]}) {
  const groups=new Map<string,BatchItem[]>();
  for(const item of items) {
    const key=longDay.format(item.start);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key)!.push(item);
  }
  return <section className="planner-preview" aria-label="Предпросмотр расписания">
    <strong><CalendarCheck size={18} aria-hidden="true"/> Ближайшие 14 дней</strong>
    {!groups.size?<p>Нет изменений в ближайшие 14 дней.</p>:
      <ul>{[...groups].map(([label,rows])=><li key={label}>
        <strong>{label}</strong>
        <div className="planner-chips">
          {rows.map(item=><span className="planner-chip" data-result={item.state} key={item.start}>
            <time dateTime={new Date(item.start).toISOString()}>{clock.format(item.start)}</time>
            {reasons[item.state]}
          </span>)}
        </div>
      </li>)}</ul>}
  </section>;
}

export function SchedulePlanner({data,saving,weekly,save,onNotice}:Props) {
  const [base,setBase]=useState<SchedulePlan>(()=>data?.plan??{version:0,weekly:[],closedDates:[]});
  const [dates,setDates]=useState<string[]>([]);
  const [periods,setPeriods]=useState<Period[]>(()=>weekly&&base.version?groupPeriods(base.weekly):[newPeriod()]);
  const [closed,setClosed]=useState(base.closedDates);
  const [preview,setPreview]=useState<Preview|null>(null);
  const [message,setMessage]=useState('');
  if(!data||data.google?.unavailable)return null;
  const now=data.now;
  const today=bangkokDate(now);
  const stale=weekly&&base.version!==data.plan.version;
  const ready=preview?.items.filter(item=>item.state==='available').map(item=>item.start)??[];
  const emptyWeekly=weekly&&periods.length===0;
  const intervals=periods.flatMap(({days,from,to})=>days.map(day=>({day,from,to})));
  const plan={weekly:intervals,version:base.version,closedDates:closed.filter(date=>date>=today)};

  function reset() {
    setPreview(null);
    setMessage('');
    onNotice('');
  }
  function load(current:SchedulePlan){
    reset();
    setBase(current);
    setClosed(current.closedDates);
    setPeriods(groupPeriods(current.weekly));
  }
  function change(rows:Period[]) {reset();setPeriods(rows);}
  async function check() {
    reset();
    if(!weekly&&!dates.length)return setMessage('Выберите хотя бы одну дату.');
    if(intervals.length>28)return setMessage('Оставьте до 28 интервалов в неделю с учётом всех выбранных дней.');
    if(weekly&&periods.some(row=>!row.days.length))return setMessage('Для каждого интервала выберите дни недели или удалите его.');
    if(periods.some(row=>!intervalStarts(today,row.from,row.to).length))
      return setMessage('Проверьте время начала и окончания приёма.');
    if(weekly&&!weeklyValid(intervals))return setMessage('Интервалы пересекаются или между встречами меньше 30 минут.');
    const starts=[...new Set(dates.flatMap(date=>periods.flatMap(row=>intervalStarts(date,row.from,row.to))))].sort((a,b)=>a-b);
    if(starts.length>240)return setMessage('За раз можно проверить до 240 часов. Выберите меньше дат или интервалов.');
    const result=await save(weekly?{action:'previewWeekly',...plan}:{action:'preview',starts});
    if(result?.batch&&!result.google?.unavailable)setPreview({items:result.batch,requestId:crypto.randomUUID()});
  }
  async function apply() {
    if(!preview||stale)return;
    const result=await save(weekly?{action:'weekly',...plan}:{action:'publish',starts:ready,requestId:preview.requestId});
    if(!result)return;
    reset();
    if(weekly){
      load(result.plan);
      onNotice(emptyWeekly?'Еженедельная запись отключена. Назначенные встречи сохранены.':'Еженедельный график сохранён.');
    }else{
      const added=result.batch?.filter(item=>item.state==='added').length??0;
      setDates([]);
      onNotice('Добавлено часов — '+added+' из '+ready.length+'.'+(added<ready.length?' Остальные уже заняты или опубликованы.':''));
    }
  }

  return <div className="schedule-planner">
    {stale&&<div role="alert">Расписание изменилось в другом окне.
      <button type="button" className="planner-link" onClick={()=>load(data.plan)}>Загрузить актуальный график</button>
    </div>}
    <fieldset disabled={saving||stale} className="planner-fields">
      {weekly?<p className="calendar-hint">Выберите дни для каждого интервала. Время в расписании будет появляться автоматически на две недели вперёд. Назначенные встречи сохранятся.</p>:
        <DatePicker now={now} selected={dates} closed={data.plan.closedDates} pick={selection=>{reset();setDates(selection);}}/>}
      <section className="planner-fields">
        <div className="planner-heading">
          <strong>Часы приёма по Бангкоку</strong>
          <button type="button" className="planner-link" disabled={periods.length>=28}
            onClick={()=>change([...periods,newPeriod()])}><Plus size={16} aria-hidden="true"/>Добавить интервал</button>
        </div>
        {emptyWeekly&&<p className="calendar-hint">Без интервалов автоматическая публикация будет отключена.</p>}
        {periods.map((row,index)=><TimeRow key={index} row={row} index={index} weekly={weekly} today={today}
          remove={weekly||periods.length>1?()=>change(periods.filter(item=>item!==row)):undefined}
          edit={next=>change(periods.map(item=>item===row?next:item))}/>)}
      </section>
      {weekly&&<ClosedDates now={now} dates={plan.closedDates} update={dates=>{reset();setClosed(dates);}}/>}
      <div className="planner-actions">
        <button type="button" className={'button '+(preview?'secondary':'primary')} onClick={check}>
          {preview?<><RotateCcw size={16} aria-hidden="true"/>Проверить заново</>:'Предпросмотр'}
        </button>
      </div>
      {message&&<p role="alert">{message}</p>}
      {preview&&<>
        <PreviewList items={preview.items}/>
        <div className="planner-actions" role="status">
          {!weekly&&!ready.length?<p>Свободных часов для публикации нет.</p>:
            <button type="button" className="button primary" onClick={apply}>
              <Check size={17} aria-hidden="true"/>
              {weekly?(emptyWeekly?'Сохранить без регулярных часов':'Сохранить график'):'Опубликовать часы ('+ready.length+')'}
            </button>}
        </div>
      </>}
    </fieldset>
  </div>;
}
