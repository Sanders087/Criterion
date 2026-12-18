import { diagnostic } from '../diagnostics.mjs';
import { z } from 'zod';
import { callJSON, aiError, type AIEnv } from '../server/ai-gateway.ts';
export type { AIEnv } from '../server/ai-gateway.ts';
import { CRITERION_TEMPLATE,resolveTemplateTitles } from './templates.ts';
import { restrictRevision } from './revision.ts';
import { reconcileFirstDraft } from './draft-integrity.ts';
import { checkedIssues } from './consistency.ts';
import { draftingRules } from './ai-prompts.ts';
import { LAWYER_PROMPT } from './legal-defaults.ts';
import { fields, type Contract, type Section, type Materials, type Issue } from './domain.ts';
function materialRules(materials: Materials) {
 return !materials.prompt || materials.prompt.trim() === LAWYER_PROMPT.trim() ? draftingRules : materials.prompt;
}
const sectionSchema=z.object({id:z.string().min(1).max(100),title:z.string().min(1).max(200),content:z.string().min(1).max(18000)});
const issueSchema=z.object({id:z.string().max(100),severity:z.enum(['high','medium','info']),title:z.string().max(200),detail:z.string().max(3000),sectionId:z.string().max(100).nullish().transform(v=>v??undefined),source:z.string().max(3000).nullish().transform(v=>v??undefined)});
function validateModelResult<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
 const start = performance.now();
 const result = schema.safeParse(value);
 const fields = { stage: 'ai_processing', durationMs: Math.round(performance.now()-start), schemaValid: result.success };
 if (!result.success) {
  diagnostic('ai.response_validation_failed', {...fields,errorCode:'AI_SCHEMA_VALIDATION_FAILED'}, 'error');
  throw aiError('AI_SCHEMA_VALIDATION_FAILED','ИИ вернул ответ неподходящего формата. Документ не изменён; повторите запрос.',result.error);
 }
 diagnostic('ai.response_validated', fields);
 return result.data;
}

export function templateSections(materials:Materials):Section[]{
 if(materials.template.trim())return z.array(sectionSchema).min(3).max(30).parse(JSON.parse(materials.template));
 return CRITERION_TEMPLATE.map(s=>({...s}));
}
export function ensureStructure(sections:Section[],expected:Section[]){
 if (sections.length !== expected.length || sections.some((s,i) => s.id !== expected[i].id || s.title !== expected[i].title)) {
  diagnostic('ai.response_validation_failed', {stage:'ai_processing',schemaValid:false,errorCode:'AI_DOCUMENT_STRUCTURE_INVALID'}, 'error');
  throw aiError('AI_DOCUMENT_STRUCTURE_INVALID','Модель изменила структуру шаблона. Исходный документ сохранён; повторите генерацию.');
 }
}
export function mergeFacts(doc:Contract,facts:Record<string,string>){
 const allowed=new Set(fields(doc.kind).map(f=>f.key));
 return {...doc.facts,...Object.fromEntries(Object.entries(facts).filter(([k,v])=>allowed.has(k)&&v.trim().length>0))};
}
export function repeatedQuestion(text:string,messages:Contract['messages']){
 const normalize=(s:string)=>s.toLowerCase().replace(/[^а-яёa-z0-9]/g,'');
 return messages.filter(m=>m.role==='assistant').some(m=>normalize(m.text)===normalize(text));
}
function modelContext(doc:Contract, materials:Materials) {
 const allowed = new Set(fields(doc.kind).map(field=>field.key));
 return {
  kind:doc.kind,
  facts:Object.fromEntries(Object.entries(doc.facts).filter(([key])=>allowed.has(key))),
  context:doc.context,
  messages:doc.messages.map(({role,text})=>({role,text})),
  legalPackage:materials.sources,
 };
}
function projectSections(sections:Section[]) {
 return sections.map(({id,title,content})=>({id,title,content}));
}

export async function interview(runtime:AIEnv,doc:Contract,materials:Materials){
 const data=await callJSON(runtime,{...modelContext(doc,materials),allowedFields:fields(doc.kind)});
 const parsed=validateModelResult(z.object({reply:z.string().min(1).max(6000),facts:z.record(z.string(),z.string().max(6000)),ready:z.boolean()}),data);
 if(repeatedQuestion(parsed.reply,doc.messages)){parsed.reply='Эти сведения уже есть в истории. Вы можете дополнить условия или перейти к черновику: неизвестные данные будут отмечены для уточнения.';parsed.ready=true}
 return parsed;
}
export async function generate(runtime:AIEnv,doc:Contract,materials:Materials,instruction?:string){
 const expected=instruction&&doc.sections.length?doc.sections:resolveTemplateTitles(templateSections(materials),doc.kind);
 const requestData={...modelContext(doc,materials),expectedSections:projectSections(expected),requestedChange:instruction,materialInstructions:materialRules(materials)};
 const draftSchema=z.object({sections:z.array(sectionSchema).min(3).max(30),issues:z.array(issueSchema).max(80)});
 function checkedDraft(value:unknown, final:boolean){
  const draft=validateModelResult(draftSchema,value);
  ensureStructure(draft.sections,expected);
  if(instruction){
   draft.sections=restrictRevision(expected,draft.sections,instruction);
   if(draft.sections.some(s=>s.content.length>18000)) return validateModelResult(draftSchema,draft);
  }else{
   const conflict=reconcileFirstDraft(doc,draft.sections);
   if(conflict && final){
    diagnostic('ai.response_validation_failed',{stage:'ai_processing',schemaValid:false,errorCode:'AI_DOCUMENT_STRUCTURE_INVALID'},'error');
    throw aiError('AI_DOCUMENT_STRUCTURE_INVALID','Срок исполнения в черновике не совпадает с согласованным. Проверьте даты и повторите генерацию.');
   }
   if(draft.sections.some(s=>s.content.length>18000)) return validateModelResult(draftSchema,draft);
  }
  return { sections:draft.sections, issues:checkedIssues(doc,draft.sections,draft.issues,instruction) };
 }
 const parsed=checkedDraft(await callJSON(runtime,requestData),false);
 const audited=await callJSON(runtime,{...requestData,originalTemplate:instruction?templateSections(materials):undefined,candidateDraft:parsed});
 return checkedDraft(audited,true);
}
export async function reviewAI(runtime:AIEnv,doc:Contract,materials:Materials):Promise<Issue[]>{
 const data=await callJSON(runtime,{...modelContext(doc,materials),sections:projectSections(doc.sections),materialInstructions:materialRules(materials)});
 const {issues}=validateModelResult(z.object({issues:z.array(issueSchema).max(80)}),data);
 return checkedIssues(doc,doc.sections,issues);
}
