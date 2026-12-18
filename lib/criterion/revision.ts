import type { RevisionChange, Section } from './domain.ts';

// A proposal never supplies the surrounding text. Addresses and replacement
// boundaries belong to the saved version, even on the second model pass.
type Line = { section:number; start:number; text:string; number:string };
type Edit = { line:Line; offset:number; old:string; next:string };
const numberOf = (text:string) => /^\s*(\d{1,3}(?:\.\d{1,3}){0,4})[.)]\s+/u.exec(text)?.[1] ?? '';
const norm = (s:string) => s.toLowerCase().replaceAll('ё','е').replace(/[\s\u00a0]+/gu,' ').trim();
const count = (text:string, token:string) => text.split(token).length-1;
function linesOf(sections:Section[]) {
  return sections.flatMap(({content},section) => [...content.matchAll(/[^\r\n]+/g)].map(m=>({
    section,start:m.index,text:m[0],number:numberOf(m[0]),
  })));
}
function uniqueMatch(text:string,pattern:RegExp) {
  const match=pattern.exec(text);
  if (!match || pattern.test(text.slice(match.index+match[0].length))) return;
  return match;
}
const duration = /(?<![\d.,])\d{1,4}(?:\s*\([а-яё -]{2,45}\))?\s+(?:(?:рабоч|календарн)[а-яё]+\s+)?(?:дн(?:ей|я)|день)(?![а-яё])/iu;
const percent = /(?<![\d.,])\d{1,3}(?:[.,]\d{1,4})?(?:\s*\([а-яё -]{2,45}\))?\s*%/iu;
const money = /(?<![\d.,])(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?(?:\s*\([а-яё -]{2,75}\))?(?=\s*(?:руб|₽))/iu;
const hours = /(?:до |не более |по )?(?<![\d.,])\d{1,3}(?:\s*\([а-яё -]{2,45}\))?\s+час(?:а|ов)?(?![а-яё])/iu;
const blank = /<…>|<\.{3}>/;
const documents = /(?:исходн[а-я]* документ|документаци[юия]|исходн[а-я]* данн)/;
const serviceAct = /(?:представ|предостав|направ|отправ|высл|переда)[а-я]* (?:заказчику |клиенту )?акт(?:а)?(?![а-я])|акт (?:направля|представля|переда|отправля)[а-я]*/;
const advance = /аванс|предоплат/;
const penalty = /(?:^| )пен(?:и|ю|я|ей)(?![а-я])|неустойк/;
const payment = /просрочк[а-я]* (?:оплат|платеж)|срок[а-я]* оплат/;
const service = /(?:просрочк|срок)[а-я]* (?:оказания услуг|выполнения работ)/;
const negated = /(?:^|\s)не (?:замен|измен|меня|трог|удал|корректир|исправ|заполня)|остав(?:ить|ьте) без изменен/;

function editsFor(original:Section[], instruction:string): Edit[] {
  const lines=linesOf(original);
  const edits:Edit[]=[];
  let ambiguous=false;
  const add=(line:Line,offset:number,old:string,next:string)=>{
    if (old===next) return;
    if (edits.some(e=>e.line===line && e.offset===offset && e.old===old && e.next===next)) return;
    if (edits.some(e=>e.line===line && offset<e.offset+e.old.length && offset+old.length>e.offset)) ambiguous=true;
    edits.push({line,offset,old,next});
  };
  // Quoted substitutions are literal, unique, and cannot use JS replacement
  // syntax. Never infer additional permissions from words inside the quotes.
  const quoted=/^(?:(?:в\s+)?(?:пункте|п\.)\s*(\d+(?:\.\d+)*)\s*[:,]?\s*)?(?:замени(?:ть|те)?|поменяй(?:те)?)\s+(?:фразу\s+|слова\s+)?[«"]([^»"\r\n]+)[»"]\s+на\s+[«"]([^»"\r\n]+)[»"][.!]?$/iu.exec(instruction.trim());
  if (quoted) {
    const [,point,old,next]=quoted;
    const matches=lines.filter(line=>(!point || line.number===point) && line.text.includes(old));
    if (matches.length!==1 || !old.trim() || !next.trim()) return [];
    const line=matches[0], offset=line.text.indexOf(old);
    if (offset!==line.text.lastIndexOf(old) || offset<(line.number ? line.text.indexOf(line.number)+line.number.length+1 : 0)) return [];
    add(line,offset,old,next);
    return edits;
  }
  // A complete point can be replaced only by the user's own wording.
  const full=/^пункт\s+(\d+(?:\.\d+)*)\s+(?:изложить|изложите)\s+в\s+(?:следующей |новой )?редакции\s*:\s*[«"]([^»"\r\n]+)[»"][.!]?$/iu.exec(instruction.trim());
  if (full) {
    const matches=lines.filter(line=>line.number===full[1]);
    if (matches.length!==1 || !full[2].trim() || numberOf(full[2])) return [];
    const line=matches[0];
    const head=/^\s*\d+(?:\.\d+)*[.)]\s+/.exec(line.text);
    if (!head || !line.text.slice(head[0].length).trim()) return [];
    add(line,head[0].length,line.text.slice(head[0].length),full[2]);
    return edits;
  }
  if (/[«»"]/.test(instruction)) return [];
  // Don't detach a point reference from the instruction that follows it.
  if (instruction.includes('?')) return [];
  const sentences=instruction.replace(/(?<![а-яё])п\.\s*(?=\d)/giu,'пункт ')
    .split(/[\r\n;!]+|\.(?=\s|$)/u).filter(s=>s.trim());
  if (sentences.length>32) return [];
  for (const raw of sentences) {
    const s=norm(raw);
    if (!s || negated.test(s)) continue;
    if (/(?:^| )(?:или|либо|например|допустим|возможно)(?![а-я])/.test(s)) return [];
    const refs=[...s.matchAll(/(?:^| )пункт(?:е|а)?\s+№?\s*(\d+(?:\.\d+)*)/g)];
    if (refs.length>1 || (/пункт[а-я]*\s+№?\s*\d/.test(s) && !refs.length)) return [];
    const ref=refs[0]?.[1];
    if (ref && lines.filter(l=>l.number===ref).length!==1) return [];
    const candidates=lines.filter(line=>(!ref || line.number===ref) && !['parties','details'].includes(original[line.section].id));
    const set=(relevant:(text:string)=>boolean, pattern:RegExp, next:string, multiple=false)=>{
      const matches=candidates.filter(line=>relevant(norm(line.text)));
      if (!matches.length || (!multiple && matches.length>1)) { ambiguous=true; return; }
      for (const line of matches) {
        const match=uniqueMatch(line.text,pattern);
        if (!match) {
          if (pattern.test(line.text) || !blank.test(line.text)) ambiguous=true;
          continue;
        }
        if (next!=='<…>' && norm(match[0]).replace(/\s*\([а-я -]+\)/g,'').replaceAll(' ','')===norm(next).replaceAll(' ','')) continue;
        add(line,match.index,match[0],next);
      }
    };
    const extend=/^(?:продлить|продлите)(?: срок оказания услуг| срок аренды)? до (\d{1,2})[ .](\d{1,2}|[а-я]+)[ .](\d{4})(?: г(?:ода)?)?$/.exec(s);
    if (extend) {
      const day=Number(extend[1]), year=Number(extend[3]);
      const month=Number(extend[2]) || 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ').indexOf(extend[2])+1;
      const until=new Date(Date.UTC(year,month-1,day));
      if (until.getUTCDate()!==day || until.getUTCMonth()!==month-1 || until.getUTCFullYear()!==year) return [];
      const next=[String(day).padStart(2,'0'),String(month).padStart(2,'0'),year].join('.');
      const range=/(?:срок (?:оказания услуг|аренды)|период исполнения).{0,85}(?:по|до) (\d{2}\.\d{2}\.\d{4})/i;
      const scopes=candidates.filter(l=>range.test(l.text));
      if (scopes.length!==1) return [];
      const line=scopes[0], hit=range.exec(line.text)!;
      const [d,m,y]=hit[1].split('.').map(Number);
      if (until.getTime()<=Date.UTC(y,m-1,d)) return [];
      add(line,hit.index+hit[0].length-hit[1].length,hit[1],next);
    }
    const clear=/(?:остав|сдела|постав|замен|укаж|убер)[а-я]*[^.!?]{0,80}(?:пропуск|незаполн|пуст|<…>)|не заполня[а-я]*/.test(s);
    const term=uniqueMatch(s,duration);
    if (term && !clear && !/(?:не согласован|не определен|возможно|например|предположим|^если )/.test(s)) {
      // Only a named action or an explicit point with a single period.
      const actions=[
        {ask:/рассмотр[а-я]* акта?|проверк[а-я]* акта?/,find:/рассмотр[а-я]* акт|рассматрива[а-я]* акт|провер[а-я]* акт/},
        {ask:/устран[а-я]* (?:недостатк|замечан)|исправлен[а-я]* недостатк/,find:/устран[а-я]* .{0,35}(?:недостат|замечан)|(?:замечан|недостат).{0,55}устран/},
        {ask:/оплат[а-я]* остатк|окончательн[а-я]* расчет/,find:/остат(?:ок|к[а-я]+)|оставш[а-я]* част|окончательн[а-я]* расчет/},
        {ask:/срок оплаты(?! (?:аванс|дополнительн|остатк))/,find:/оплат[а-я]*|расчет[а-я]*|перечисл[а-я]*/},
        {ask:/аванс|предоплат/,find:advance},
        {ask:/уведомлен[а-я]*.{0,30}(?:расторжен|прекращен)/,find:/уведом[а-я]*.{0,40}(?:расторжен|прекращен)|(?:расторг|прекрат).{0,98}уведом/},
      ];
      const chosen=actions.filter(a=>a.ask.test(s));
      if (chosen.length>1) return [];
      if (chosen.length===1 || (ref && /срок/.test(s)))
        set(t=>(!chosen.length || chosen[0].find.test(t)) && duration.test(t),duration,term[0]);
    }
    if (clear) {
      if (/срок[а-я]* (?:передач|предоставлен)/.test(s) && documents.test(s))
        set(t=>documents.test(t) && /предостав|переда/.test(t) && !/расторг|отказ/.test(t),duration,'<…>');
      if (/срок[а-я]* (?:направления|отправки|выставления|передачи|предоставления) акта/.test(s))
        set(t=>serviceAct.test(t) && (duration.test(t) || blank.test(t)) && !/заказчик (?:направ|переда|представ)|акт исполнителю/.test(t),duration,'<…>');
      if (penalty.test(s) && /размер|ставк/.test(s)) {
        const pay=payment.test(s), perform=service.test(s);
        set(t=>penalty.test(t) && (pay===perform || (pay ? payment.test(t) : service.test(t))),percent,'<…>',true);
      }
      if (advance.test(s) && /срок/.test(s))
        set(t=>advance.test(t) && !/остат|оставш|окончательн/.test(t),duration,'<…>');
    }
    const share=uniqueMatch(s,percent);
    if (share && advance.test(s) && !penalty.test(s) && !/не согласован[а-я]* (?:размер|дол)/.test(s))
      set(t=>advance.test(t),percent,share[0]);
    const price=uniqueMatch(s,money);
    if (price && /цен[ауые]|стоимост|плат[ау]|рублей в месяц/.test(s) && !/дополнительн|пен[ия]|неустойк|аванс|выезд|штраф/.test(s))
      set(t=>/цен[ауые]|стоимост|за месяц|в месяц/.test(t) && !/выезд|неустойк|аванс|убыт|штраф/.test(t),money,price[0]);
    const cap=/планов[а-я]* выезд[а-я]*.{0,70}?(?:до|не более) (\d{1,3}) час/.exec(s);
    if (cap) {
      const visits=candidates.filter(l=>/планов[а-я]* выезд/.test(norm(l.text)));
      if (visits.length!==1) ambiguous=true;
      for (const line of visits) {
        const index=line.text.search(/планов[а-яё]*\s+выезд/iu);
        const m=index>=0 && hours.exec(line.text.slice(index));
        if (!m || /поддержк|диагностик/i.test(line.text.slice(index,index+m.index).toLowerCase())) {ambiguous=true;continue;}
        if (/^(до|не более) /iu.test(m[0]) && Number(m[0].match(/\d+/)?.[0])===Number(cap[1])) continue;
        add(line,index+m.index,m[0],'до '+cap[1]+' '+(Number(cap[1])%10===1 && Number(cap[1])%100!==11?'часа':'часов'));
      }
    }
  }
  return ambiguous ? [] : edits;
}

export function restrictRevision(original:Section[], proposal:Section[], instruction:string) {
  const edits=editsFor(original,instruction);
  const proposed=linesOf(proposal);
  // A multi-part request is atomic. If the model drops one required change
  // or renumbers its target, don't silently save only the remaining parts.
  const sourceLines = new Map<string,number>();
  for (const line of linesOf(original)) if (line.number) {
    const key=line.section+':'+line.number;
    sourceLines.set(key,(sourceLines.get(key)??0)+1);
  }
  for (const {line,old,next} of edits) {
    if (line.number && sourceLines.get(line.section+':'+line.number)!==1) return original;
    const options=proposed.filter(l=>l.section===line.section && (line.number ? l.number===line.number : !l.number));
    const matches=options.filter(l=>count(l.text,next)>count(line.text,next) && count(l.text,old)<count(line.text,old));
    if (matches.length!==1 || (line.number && options.length!==1)) return original;
  }
  return applyChanges(original,addresses(original,edits)) ?? original;
}

function addresses(original:Section[], edits:Edit[]) {
  return edits.sort((a,b)=>a.line.section-b.line.section || a.line.start+a.offset-b.line.start-b.offset)
    .map(({line,offset,old,next})=>({
      sectionId:original[line.section].id, point:line.number,
      start:line.start+offset, before:old, after:next,
    }));
}

// Produce stable offsets from the user's approved scope, not from a diff
// guessed between two model outputs. Called only after both AI passes.
export function previewChanges(original:Section[], filtered:Section[], instruction:string): RevisionChange[] {
  const changes=addresses(original,editsFor(original,instruction)).map(change=>({...change,id:crypto.randomUUID()}));
  if (!changes.length || changes.length>100) return [];
  const all=applyChanges(original,changes);
  if (!all || all.length!==filtered.length || all.some((s,i)=>s.id!==filtered[i].id ||
      s.title!==filtered[i].title || s.content!==filtered[i].content)) return [];
  return changes;
}

// The original document stays immutable. Resolve offsets in the original UTF-16
// strings and append unchanged slices, so lengths of earlier edits don't matter.
type Replacement = Omit<RevisionChange,'id'>;
export function applyChanges(original:Section[], changes:Replacement[]): Section[] | undefined {
  const result=original.map(section=>({...section}));
  const targets=new Map(result.map(section=>[section.id,section]));
  if (targets.size!==result.length) return;
  const bySection=new Map<string,Replacement[]>();
  for (const change of changes) {
    if (!targets.has(change.sectionId)) return;
    const items=bySection.get(change.sectionId) ?? [];
    items.push(change);
    bySection.set(change.sectionId,items);
  }
  for (const [id,items] of bySection) {
    const target=targets.get(id)!;
    let offset=0, content='';
    for (const {start,before,after} of items.sort((a,b)=>a.start-b.start)) {
      if (!Number.isSafeInteger(start) || start<offset || !before || before===after ||
          !target.content.startsWith(before,start)) return;
      content+=target.content.slice(offset,start)+after;
      offset=start+before.length;
    }
    target.content=content+target.content.slice(offset);
    if (!target.content.trim() || target.content.length>18000) return;
  }
  return result;
}
