import type { Contract, Issue, RevisionChange, Section } from './domain.ts';
import { review, snapshot } from './domain.ts';
import { HttpError } from './app-error.ts';
import { applyChanges, previewChanges } from './revision.ts';
import { consistencyIssues } from './consistency.ts';

export function prepareRevision(doc:Contract, text:string, result:{sections:Section[];issues:Issue[]}) {
  const changes=previewChanges(doc.sections,result.sections,text);
  if (!changes.length) throw new HttpError(400,'Текст не изменён. Укажите точную замену в формате «Замените "старый текст" на "новый текст"».');
  doc.pendingRevision={id:crypto.randomUUID(),text,changes,issues:result.issues};
}

// Describe accepted values without copying surrounding personal data or a
// request that also mentions rejected values into future model calls.
function acceptedTerm(change:RevisionChange, original:Section[]) {
  const section=original.find(s=>s.id===change.sectionId)!.content;
  const line=section.slice(section.lastIndexOf('\n',change.start-1)+1).split(/\r?\n/,1)[0].toLowerCase();
  const value=change.after;
  let term='новое значение «'+value+'»';
  if (/^\d+(?:[,.]\d+)?\s*%$/.test(value) && /аванс|предоплат/.test(line)) term='аванс '+value;
  if (/^\d[\d\s,.]*$/.test(value) && /в месяц|ежемесячн/.test(line)) term='стоимость '+value+' рублей в месяц';
  if (/^до \d+ час/.test(value)) term='плановый выезд '+value;
  if (/^\d+ .*(?:день|дня|дней)$/.test(value)) {
    if (/рассмотр[а-я]* акт|провер[а-я]* акт/.test(line)) term='срок проверки акта '+value;
    else if (/недостат|замечан/.test(line)) term='устранить недостатки за '+value;
    else if (/оставш|остаток/.test(line)) term='остаток в течение '+value;
  }
  return (change.point ? 'Пункт '+change.point : 'Выбранный фрагмент')+' — '+term+'.';
}

// The enclosing document update checks ownership, access, revision, and lock
// atomically. No client-supplied offsets, original text or replacement text.
export function resolveRevision(doc:Contract, previewId:string, acceptedIds:string[], at:string) {
  const preview=doc.pendingRevision;
  if (!preview || preview.id!==previewId)
    throw new HttpError(409,'Предпросмотр устарел. Откройте актуальную версию договора.');
  const ids=new Set(acceptedIds);
  const selected=preview.changes.filter(change=>ids.has(change.id));
  if (ids.size!==acceptedIds.length || selected.length!==ids.size)
    throw new HttpError(400,'Проверьте выбранные правки.');
  if (!selected.length) {
    delete doc.pendingRevision;
    return;
  }
  const sections=applyChanges(doc.sections,selected);
  if (!sections) throw new HttpError(409,'Не удалось совместить выбранные правки. Откройте договор заново.');
  const all=selected.length===preview.changes.length;
  // Never send rejected requests to the next interview as accepted facts.
  // The audit of the full proposal is also invalid after a partial decision.
  const text=all ? preview.text : 'Приняты только выбранные изменения.\n'+selected.map(change=>acceptedTerm(change,doc.sections)).join('\n');
  delete doc.pendingRevision;
  doc.sections=sections;
  doc.engine='ai';
  doc.messages.push({id:crypto.randomUUID(),role:'user',text:'Правка: '+text,at});
  doc.issues=[...(all && preview.issues ? preview.issues : consistencyIssues(doc)),...review(doc)];
  doc.reviewedAt=all ? at : undefined;
  doc.versions.push(snapshot(doc,all ? 'Правка по запросу' : 'Выбранные правки ('+selected.length+' из '+preview.changes.length+')'));
  doc.stage='review';
}
