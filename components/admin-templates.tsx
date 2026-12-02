'use client';
import { useState } from 'react';
import { KINDS, type Issue, type Kind, type Section } from '../lib/criterion/domain';
import { asClientError, requestJson } from '../lib/criterion/client-session';

type Template = {kind:Kind; active:number; version:number; history:{version:number;createdAt:number}[]; sections:Section[]};
type Sample = {sections:Section[]; issues:Issue[]; priceFound:boolean; termFound:boolean};
type Privacy = {masked:boolean; restored:boolean; amountPreserved:boolean};
const endpoint='/api/admin/templates';
const label=(v:number)=>v===0?'Базовый шаблон':'Версия '+v;
const jsonRequest=(method:string,data:unknown)=>({method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});

export function AdminTemplates({initial}:{initial:Template}) {
  const [view,setView]=useState(initial), [sections,setSections]=useState(initial.sections);
  const [busy,setBusy]=useState(''), [notice,setNotice]=useState(''), [error,setError]=useState('');
  const [sample,setSample]=useState<Sample|null>(null), [privacy,setPrivacy]=useState<Privacy|null>(null);
  const dirty=JSON.stringify(sections)!==JSON.stringify(view.sections);
  async function run(action:string,callback:()=>Promise<void>) {
    setBusy(action);setError('');setNotice('');
    try { await callback(); } catch(cause) {setError(asClientError(cause,'ui').message);}
    finally {setBusy('');}
  }
  function show(next:Template) {setView(next);setSections(next.sections);setSample(null);}
  function open(kind:Kind,version?:number) {
    if(dirty&&!window.confirm('Загрузить шаблон и сбросить несохранённые правки?'))return;
    void run('open',async()=>show(await requestJson<Template>(endpoint+'?kind='+kind+(version===undefined?'':'&version='+version),{cache:'no-store'},'open')));
  }
  function edit(index:number,field:keyof Section,value:string) {
    setSections(rows=>rows.map((row,i)=>i===index?{...row,[field]:value}:row));
    setSample(null);setNotice('');
  }
  const versions=[...new Set([view.version,...view.history.map(item=>item.version),0])].sort((a,b)=>b-a);
  return <section><header className="admin-head"><div><h1>Шаблоны и качество</h1><p>Публикация задаёт исходный шаблон для новых договоров выбранного вида.</p></div></header>
    <fieldset className="admin-card staff-editor" disabled={Boolean(busy)}>
      <legend>Редактор шаблона</legend>
      <div className="admin-toolbar">
        <label>Вид договора<select value={view.kind} onChange={e=>open(e.target.value as Kind)}>{KINDS.map(k=><option key={k.id} value={k.id}>{k.name}</option>)}</select></label>
        <label>Версия<select value={view.version} onChange={e=>open(view.kind,Number(e.target.value))}>{versions.map(v=><option key={v} value={v}>{label(v)}{v===view.active?' · действует':''}</option>)}</select></label>
        <button type="button" className="button secondary" onClick={()=>open(view.kind)}>Загрузить действующую</button>
      </div>
      {view.version!==view.active&&<p>Открыта предыдущая версия. Публикация сохранит её как новую.</p>}
      {sections.map((s,i)=><details className="staff-section" key={i}><summary>{i+1}. {s.title||'Новый раздел'}</summary>
        <label>Код раздела<input value={s.id} maxLength={80} onChange={e=>edit(i,'id',e.target.value)}/></label>
        <label>Заголовок<input value={s.title} maxLength={200} onChange={e=>edit(i,'title',e.target.value)}/></label>
        <label>Текст<textarea rows={7} value={s.content} maxLength={18000} onChange={e=>edit(i,'content',e.target.value)}/></label>
        <button type="button" className="text-button" disabled={sections.length<=3} onClick={()=>{setSample(null);setSections(sections.filter((_,idx)=>idx!==i));}}>Удалить раздел</button>
      </details>)}
      <div className="admin-toolbar"><button type="button" className="button secondary" disabled={sections.length>=30} onClick={()=>{setSample(null);setSections([...sections,{id:'section_'+crypto.randomUUID().slice(0,8),title:'Новый раздел',content:''}]);}}>Добавить раздел</button>
        <button type="button" className="button primary" disabled={!dirty&&view.version===view.active} onClick={()=>void run('publish',async()=>{
          const next=await requestJson<Template>(endpoint,jsonRequest('PUT',{kind:view.kind,sections,expected:view.active}),'save');
          show(next);setNotice('Опубликована версия '+next.active+'.');
        })}>Опубликовать версию</button></div>
    </fieldset>
    <section className="admin-card"><h2>Проверка на примере</h2><p>Проверка ПДн проверяет замену и восстановление тестовой почты. Проверка с ИИ отправляет два запроса модели с открытым шаблоном, суммой 48 000 рублей и сроком 30 календарных дней.</p>
      <div className="admin-toolbar"><button className="button secondary" disabled={Boolean(busy)} onClick={()=>void run('pii',async()=>{setPrivacy(null);setPrivacy(await requestJson<Privacy>(endpoint,jsonRequest('POST',{action:'pii'}),'ui'));})}>Проверить ПДн</button>
      <button className="button secondary" disabled={Boolean(busy)} onClick={()=>void run('generate',async()=>{setSample(null);setSample(await requestJson<Sample>(endpoint,jsonRequest('POST',{action:'generate',sections,kind:view.kind}),'generate'));})}>Проверить с ИИ</button></div>
      {privacy&&<ul><li>Почта скрыта при отправке — {privacy.masked?'да':'нет'}</li><li>Сумма сохранена — {privacy.amountPreserved?'да':'нет'}</li><li>Исходный текст восстановлен — {privacy.restored?'да':'нет'}</li></ul>}
      {sample&&<div><p>Указанная сумма найдена — {sample.priceFound?'да':'нет'}. Срок найден — {sample.termFound?'да':'нет'}.</p>
        <details><summary>Посмотреть результат и замечания</summary>{sample.sections.map(s=><article key={s.id}><h3>{s.title}</h3><p className="staff-text">{s.content}</p></article>)}<h3>Замечания модели</h3>{sample.issues.length?sample.issues.map((v,i)=><p key={i}>{v.title} — {v.detail}</p>):<p>Нет замечаний.</p>}</details></div>}
    </section>
    <p role="status">{busy?'Запрос выполняется…':notice}</p>{error&&<p role="alert">{error}</p>}
  </section>;
}
