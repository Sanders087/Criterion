import { AppError } from './app-error.ts';

type Settings = { AI_CONTENT_ENABLED?: string; OPENAI_API_KEY?: string };

const approvedModels = new Set(['gpt-4.1','gpt-4.1-mini','gpt-4.1-nano','gpt-4o','gpt-4o-mini']);
export const approvedModel = (model: string) => approvedModels.has(model);

// Only an explicit server setting enables external processing.
export function aiContentEnabled(env: Settings) {
  return env.AI_CONTENT_ENABLED === 'true' && Boolean(env.OPENAI_API_KEY?.trim());
}

export function requireAiContent(env: Settings) {
  if (aiContentEnabled(env)) return;
  const configured = Boolean(env.OPENAI_API_KEY?.trim());
  throw new AppError({
    status: 503,
    code: configured ? 'AI_CONTENT_PAUSED' : 'AI_CONFIG_INVALID',
    publicMessage: configured
      ? 'Обработка договора с ИИ временно приостановлена. Можно сохранить условия и вернуться позже.'
      : 'ИИ пока не подключён. Выберите анкету.',
    service: 'ai',
    stage: 'ai_processing',
    retryable: false,
  });
}
