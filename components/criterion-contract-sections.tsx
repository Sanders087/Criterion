'use client';
import {useState} from 'react';
import {Plus,Trash2} from 'lucide-react';
import {uid,type Contract,type Section} from '../lib/criterion/domain';
import {sectionHeading,textRuns} from '../lib/criterion/format';

export function ContractSections({doc,sections,editing,disabled,onChange}:{
 doc:Contract;sections:Section[];editing:boolean;disabled:boolean;onChange:(sections:Section[])=>void;
}) {
 const [removing,setRemoving]=useState<string|null>(null);
 function change(id:string,patch:Partial<Section>){onChange(sections.map(s=>s.id===id?{...s,...patch}:s))}
 return <div className="contract-content">
  <h2>{doc.title}</h2>
  {sections.map((s,index)=><section key={s.id} id={`section-${s.id}`} className="contract-section">
   {editing&&<div className="section-edit-controls">
    <label className="section-title-field">Название раздела {index+1}<input value={s.title} maxLength={200} required disabled={disabled}
     onChange={e=>change(s.id,{title:e.target.value})}/></label>
    <button type="button" className="text-button" aria-label={`Удалить раздел «${s.title}»`} disabled={disabled||sections.length===1}
     title={sections.length===1?'В договоре должен остаться хотя бы один раздел':undefined} onClick={()=>setRemoving(s.id)}><Trash2 size={16}/>Удалить раздел</button>
    {removing===s.id&&<div className="section-delete-confirm" role="alert">
     <p>Удалить раздел «{s.title}» вместе с текстом? Изменение вступит в силу после сохранения договора.</p>
     <button type="button" className="button danger small-button" disabled={disabled} onClick={()=>{onChange(sections.filter(item=>item.id!==s.id));setRemoving(null)}}>Подтвердить удаление</button>
     <button type="button" className="text-button" onClick={()=>setRemoving(null)}>Оставить раздел</button>
    </div>}
    <label className="section-content-field">Текст раздела {index+1}<textarea value={s.content} rows={Math.max(4,Math.min(15,s.content.split('\n').length+3))}
     maxLength={18000} disabled={disabled} onChange={e=>change(s.id,{content:e.target.value})}/></label>
   </div>}
   <div className={editing?'section-preview print-only':'section-preview'}>
    {sectionHeading(s)&&<h3>{sectionHeading(s)}</h3>}
    <p>{textRuns(s.content,doc,s.id).map((run,i)=>run.missing?<mark key={i}>{run.text}</mark>:run.bold?<strong key={i}>{run.text}</strong>:run.text)}</p>
   </div>
  </section>)}
  {editing&&<div className="section-edit-controls section-add">
   <button type="button" className="button secondary" disabled={disabled||sections.length>=30} onClick={()=>onChange([...sections,{id:uid(),title:'Новый раздел',content:''}])}><Plus size={16}/>Добавить раздел</button>
   {sections.length>=30&&<p>В договоре может быть до 30 разделов.</p>}
  </div>}
 </div>;
}
