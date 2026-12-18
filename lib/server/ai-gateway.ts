import { diagnostic } from '../diagnostics.mjs';
import { technicalCause, AppError } from '../criterion/app-error.ts';
import { checkSerializedRequest } from './ai-egress.ts';
import type { Contract, Section, Issue, fields } from '../criterion/domain.ts';
import { PrivacyError, protectRequest, PII_INSTRUCTION } from '../criterion/privacy.ts';
import { trustedDetector, type PrivacyEnv } from '../criterion/privacy-detector.ts';
import { approvedModel, requireAiContent } from '../criterion/ai-policy.ts';
import { bindPersonalSigners, checkRoleReferences, ROLE_INSTRUCTION, standardSignaturePositions } from '../criterion/privacy-roles.ts';
import { draftPrompt, interviewPrompt, reviewPrompt } from '../criterion/ai-prompts.ts';

export type AIEnv=PrivacyEnv & {OPENAI_API_KEY?:string;OPENAI_MODEL?:string;AI_CONTENT_ENABLED?:string};

type Base = Pick<Contract, 'kind'|'facts'|'context'> & {
  messages: Pick<Contract['messages'][number], 'role'|'text'>[];
  legalPackage: string;
};
type Draft = Base & { materialInstructions: string; expectedSections: Section[]; requestedChange?: string };
type Input =
  | (Base & { allowedFields: ReturnType<typeof fields> })
  | Draft
  | (Draft & { originalTemplate?: Section[]; candidateDraft: {sections:Section[]; issues:Issue[]} })
  | (Base & { materialInstructions: string; sections: Section[] });

export function aiError(code: string, message: string, cause?: unknown, upstreamStatus?: number) {
 return new AppError({ status: code === 'AI_TIMEOUT' ? 504 : 500, code, publicMessage: message,
  service: 'ai', stage: 'ai_processing', cause, upstreamStatus });
}

function systemPrompt(data: Input) {
 if ('allowedFields' in data) return interviewPrompt;
 if ('sections' in data) return reviewPrompt;
 return draftPrompt(data.expectedSections.length, Boolean(data.requestedChange), 'candidateDraft' in data);
}

export async function callJSON(runtime:AIEnv,data:Input){
 const model = runtime.OPENAI_MODEL || 'gpt-4.1';
 if (!runtime.OPENAI_API_KEY) {
  diagnostic('ai.request_failed', {model,stage:'ai_processing',errorCode:'AI_CONFIG_INVALID',durationMs:0}, 'error');
  throw aiError('AI_CONFIG_INVALID','ИИ пока не подключён. Используйте анкету или подключите API в настройках сервиса.');
 }
 requireAiContent(runtime);
 if (!approvedModel(model)) throw aiError('AI_CONFIG_INVALID', 'Модель не разрешена настройками сервиса.');
 // Only the operation and a bounded section count select the system text.
 // Every user-controlled string goes through the detector in the data role.
 const instruction = systemPrompt(data);
 const signaturePositions = standardSignaturePositions(data);
 const protectedRequest = await protectRequest({instruction:'',data}, trustedDetector(runtime));
 // Strings are immutable. Do not reserialize or change the request after validation.
 const body = JSON.stringify({model,messages:[{role:'system',content:instruction+'\n'+PII_INSTRUCTION+'\n'+ROLE_INSTRUCTION},{role:'user',content:JSON.stringify(bindPersonalSigners(protectedRequest.payload.data,signaturePositions))}],response_format:{type:'json_object'},max_completion_tokens:12000});
 const started = performance.now();
 try {
  checkSerializedRequest(body);
 } catch {
  diagnostic('pii.stage_failed', { stage:'egress_validation', errorCode:'PII_RESIDUAL_DETECTED',
   durationMs:Math.round(performance.now()-started) }, 'error');
  throw new PrivacyError('PII_RESIDUAL_DETECTED','egress_validation');
 }
 requireAiContent(runtime);
 diagnostic('pii.stage_completed', {stage:'egress_validation',durationMs:Math.round(performance.now()-started)});
 const requestStart = performance.now();
 const fields: {stage: string; model: string; upstreamStatus?: number; providerRequestId?: string;
   finishReason?: string; inputTokens?: number; outputTokens?: number} = {stage:'ai_processing',model};
 diagnostic('ai.request_started',fields);
 let reading = false;
 try {
  const response = await fetch('https://api.openai.com/v1/chat/completions',{
   method:'POST',headers:{Authorization:`Bearer ${runtime.OPENAI_API_KEY}`,'Content-Type':'application/json'},
   body, redirect:'error', signal:AbortSignal.timeout(80000)
  });
  reading = true;
  fields.upstreamStatus = response.status;
  fields.providerRequestId = response.headers.get('x-request-id') ?? undefined;
  if (!response.ok) {
   await response.body?.cancel().catch(() => {});
   if (response.status===401 || response.status===403) throw aiError('AI_AUTH_FAILED','API отклонил ключ. Документ сохранён; администратору нужно проверить подключение.',undefined,response.status);
   if (response.status===429) throw aiError('AI_RATE_LIMITED','Лимит ИИ временно исчерпан. Документ сохранён. Попробуйте позже.',undefined,response.status);
   throw aiError('AI_PROVIDER_ERROR','Сервис ИИ недоступен. Попробуйте позже.',undefined,response.status);
  }
  const result = await response.json();
  const choice = result?.choices?.[0];
  fields.finishReason = choice?.finish_reason;
  fields.inputTokens = result?.usage?.prompt_tokens;
  fields.outputTokens = result?.usage?.completion_tokens;
  if (fields.finishReason === 'length') throw aiError('AI_OUTPUT_TRUNCATED','Ответ ИИ оборвался по лимиту длины. Договор не заменён. Сократите дополнительные материалы.');
  if (typeof choice?.message?.content !== 'string') throw aiError('AI_RESPONSE_INVALID','ИИ вернул ответ неподходящего формата. Документ не изменён; повторите запрос.');
  const parsed: unknown = JSON.parse(choice.message.content);
  let restored: unknown;
  try {
   restored = protectedRequest.restore(parsed);
   checkRoleReferences(protectedRequest.payload.data, parsed);
  }
  catch (cause) {
   if (cause instanceof PrivacyError && cause.code==='PII_ROLE_MISMATCH') {
    diagnostic('pii.stage_failed',{stage:'pii_restoration',errorCode:cause.code,
     durationMs:Math.round(performance.now()-requestStart)},'error');
   }
   throw new PrivacyError('AI_PII_RESTORE_FAILED','pii_restoration',cause);
  }
  diagnostic('ai.request_completed',{...fields,durationMs:Math.round(performance.now()-requestStart)});
  return restored;
 } catch (cause) {
  const timeout = cause instanceof Error && ['TimeoutError','AbortError'].includes(cause.name);
  const malformed = reading && cause instanceof SyntaxError;
  const error = cause instanceof AppError ? cause
   : timeout ? aiError('AI_TIMEOUT','ИИ не ответил вовремя. Предыдущая версия сохранена; повторите запрос.',cause)
   : malformed ? aiError('AI_RESPONSE_INVALID','ИИ вернул ответ неподходящего формата. Документ не изменён; повторите запрос.',cause)
   : aiError('AI_NETWORK_ERROR','Не удалось получить ответ ИИ. Документ сохранён.',cause);
  diagnostic('ai.request_failed',{...fields,stage:error.stage,durationMs:Math.round(performance.now()-requestStart),
   errorCode:error.code,causeCode:technicalCause(error)},'error');
  throw error;
 }
}
