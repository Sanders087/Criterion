import type {Section} from './domain';

export type TextChange={kind:'same'|'insert'|'delete';text:string};

// Keep exact spelling, whitespace and punctuation. Bound work for long pasted clauses.
const tokens=(text:string)=>text.match(/[\p{L}\p{M}]+|\p{N}+|\s+|[^\s]/gu)??[];
export function textChanges(previous:string,current:string):TextChange[]{
  const parts:TextChange[]=[];
  function append(kind:TextChange['kind'],text:string){
    if(!text)return;
    const last=parts.at(-1);
    if(last?.kind===kind)last.text+=text;
    else parts.push({kind,text});
  }
  const a=tokens(previous),b=tokens(current);
  let start=0,stopA=a.length,stopB=b.length;
  while(start<stopA&&start<stopB&&a[start]===b[start])start++;
  while(stopA>start&&stopB>start&&a[stopA-1]===b[stopB-1]){stopA--;stopB--;}
  append('same',a.slice(0,start).join(''));
  const rows=stopA-start+1,cols=stopB-start+1;
  if(rows===1||cols===1||rows*cols>150_000){
    append('delete',a.slice(start,stopA).join(''));
    append('insert',b.slice(start,stopB).join(''));
  }else{
    const lcs=new Uint16Array(rows*cols);
    for(let i=rows-2;i>=0;i--)for(let j=cols-2;j>=0;j--){
      const k=i*cols+j;
      lcs[k]=a[start+i]===b[start+j]?1+lcs[k+cols+1]:Math.max(lcs[k+cols],lcs[k+1]);
    }
    let i=start,j=start;
    while(i<stopA||j<stopB){
      const k=(i-start)*cols+j-start;
      if(i<stopA&&j<stopB&&a[i]===b[j]){append('same',a[i++]);j++;}
      else if(j===stopB||(i<stopA&&lcs[k+cols]>=lcs[k+1]))append('delete',a[i++]);
      else append('insert',b[j++]);
    }
  }
  append('same',a.slice(stopA).join(''));
  return parts;
}

type Content={title:string;sections:Section[]};
const normalized=(text:string)=>text.trim().replace(/\s+/gu,' ');
export function sameReviewText(a:Content,b:Content){
  return normalized(a.title)===normalized(b.title)&&a.sections.length===b.sections.length&&
    a.sections.every((s,i)=>normalized(s.title)===normalized(b.sections[i].title)&&
      normalized(s.content)===normalized(b.sections[i].content));
}
export function changedClauses(before:Content,after:Content){
  const updates:{label:string;previous:string;current:string}[]=[];
  function add(label:string,previous='',current=''){
    if(previous!==current)updates.push({label,previous,current});
  }
  add('Название договора',before.title,after.title);
  const old=new Map(before.sections.map((s,i)=>[s.id,{...s,position:i}]));
  after.sections.forEach((s,i)=>{
    const prior=old.get(s.id);
    const label=s.title||'Раздел '+(i+1);
    if(prior&&prior.position!==i)add('Порядок раздела «'+label+'»',String(prior.position+1),String(i+1));
    add('Заголовок раздела '+(i+1),prior?.title,s.title);
    add(label,prior?.content,s.content);
    old.delete(s.id);
  });
  for(const s of old.values())add('Удалён раздел '+(s.position+1),[s.title,s.content].join('\n'));
  return updates;
}
