'use client';
import {useEffect,useState} from 'react';
import {requestJson} from '../lib/criterion/client-session';
import type {Contract,Section} from '../lib/criterion/domain';

export function DraftPreview({doc}:{doc:Contract}){
 const [sections,setSections]=useState<Pick<Section,'title'|'content'>[]|null>(null);
 const [attempt,retry]=useState(0);
 useEffect(()=>{
   const controller=new AbortController();
   requestJson<Pick<Section,'title'|'content'>[]>('/api/documents/'+doc.id+'?preview=1',
     {signal:controller.signal,cache:'no-store'},'open',v=>Array.isArray(v)&&v.length>0)
     .then(data=>{if(!controller.signal.aborted)setSections(data)})
     .catch(()=>{if(!controller.signal.aborted)setSections([])});
   return ()=>controller.abort();
 },[doc.id,attempt]);
 if(!sections)return <p role="status">Открываем черновик…</p>;
 if(!sections.length)return <p role="alert">Не удалось открыть текст. <button className="text-button" onClick={()=>{setSections(null);retry(n=>n+1)}}>Повторить</button></p>;
 return <>
   <p>Прочитайте весь договор бесплатно. После оплаты можно внести правки, скопировать текст и скачать файл.</p>
   <article className="draft-preview" aria-label="Черновик договора" onCopy={e=>e.preventDefault()} onCut={e=>e.preventDefault()} onDragStart={e=>e.preventDefault()} onContextMenu={e=>e.preventDefault()}>
    <h2>{doc.title}</h2>
    {sections.map(({title,content},i)=><section key={i}><h3>{title}</h3><p>{content}</p></section>)}
   </article>
 </>;
}
