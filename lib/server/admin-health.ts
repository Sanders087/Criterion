import { systemNames, type CheckReport, type CheckStep, type SystemTest } from '../criterion/admin-health-types';
import { runCheckoutProbe } from '../criterion/admin-checkout-probe';
import {runGoogleProbe} from '../criterion/google-probe';
import {hasFulfillmentOperator} from '../criterion/admin-access';
import { mailReady, type MailConfig } from '../criterion/mail';
import { testPrivacySample } from '../criterion/privacy-sample';
import type { PrivacyEnv } from '../criterion/privacy-detector';
import { bankRequest, checkoutConfig, type TBankEnv } from '../criterion/tbank';
import { env } from '../runtime';
import { aiContentEnabled, approvedModel } from '../criterion/ai-policy';
import { sqliteHealth, readProbeJson } from './health';

type Service = Exclude<SystemTest,'all'|'googleCalendar'>;
type Result = Pick<CheckStep,'status'|'detail'>;
const passed = (detail:string):Result => ({status:'passed',detail});
const failed = (detail:string):Result => ({status:'failed',detail});
const skipped = (detail:string):Result => ({status:'skipped',detail});

async function providerRead(url: string | URL, token?: string) {
  const response = await fetch(url, {
    method:'GET', headers:token ? {Authorization:'Bearer '+token} : {},
    redirect:'manual', cache:'no-store', signal:AbortSignal.timeout(4500),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return {status:response.status, data:null};
  }
  return {status:response.status, data:await readProbeJson(response, 16_384)};
}

async function checkService(service: Service): Promise<Result> {
  switch (service) {
    case 'sqlite': {
      const state = sqliteHealth();
      return state.functional ? passed('Схема базы актуальна, процессу доступны файлы SQLite для записи.')
        : failed('Проверьте доступ к файлу SQLite и состояние миграций.');
    }
    case 'piiDetector': {
      if (!env.PII_ANALYZER_URL && !env.PII_ANALYZER_TOKEN) return skipped('Детектор ПДн не настроен.');
      const sample = await testPrivacySample(env as PrivacyEnv);
      return sample.masked && sample.amountPreserved && sample.restored
        ? passed('В тестовой фразе скрыта почта, сумма сохранена, исходный текст восстановлен.')
        : failed('Маскирование или восстановление тестовой фразы дало неверный результат.');
    }
    case 'ai': {
      if (!env.OPENAI_API_KEY?.trim()) return skipped('Ключ ИИ не настроен.');
      if (!aiContentEnabled({ AI_CONTENT_ENABLED:env.AI_CONTENT_ENABLED, OPENAI_API_KEY:env.OPENAI_API_KEY })) return skipped('Обработка договоров с ИИ приостановлена.');
      const model = env.OPENAI_MODEL || 'gpt-4.1';
      if (!approvedModel(model)) return failed('Проверьте имя модели в настройках.');
      const reply = await providerRead('https://api.openai.com/v1/models/'+encodeURIComponent(model),env.OPENAI_API_KEY);
      if (reply.status===403) return skipped('API запретил чтение сведений о модели. Генерация этим тестом не проверяется.');
      return reply.status===200 && reply.data?.id===model && reply.data.object==='model'
        ? passed('API вернул сведения о настроенной модели. Запросов на генерацию не было.')
        : failed('API не подтвердил доступ к настроенной модели.');
    }
    case 'resend': {
      if (!env.RESEND_API_KEY) return skipped('Ключ почтового сервиса не настроен.');
      if (!mailReady(env as MailConfig)) return failed('Проверьте настройки почты и публичного адреса.');
      const reply = await providerRead('https://api.resend.com/domains?limit=1',env.RESEND_API_KEY);
      if (reply.status===403) return skipped('Resend запретил чтение доменов. Это допустимо для ключа с правом только на отправку. Доставка письма не проверялась.');
      return reply.status===200 && Array.isArray(reply.data?.data)
        ? passed('Resend принял ключ и ответил на запрос доменов. Письмо не отправлялось.')
        : failed('Не удалось подтвердить доступ к API почтового сервиса.');
    }
    case 'bank': {
      if (env.TBANK_ENABLED!=='true') return skipped('Приём платежей выключен.');
      const {terminalKey} = checkoutConfig(env as TBankEnv);
      // CheckOrder is read-only. Its expected "order missing" response must not enter payment failure metrics.
      const orderId = crypto.randomUUID();
      const answer = await bankRequest(env as TBankEnv,'CheckOrder',{OrderId:orderId},performance.now()+5000,()=>{});
      const missing = answer.Success===false && String(answer.ErrorCode)==='335' &&
        (answer.OrderId===undefined || answer.OrderId===orderId) &&
        (answer.TerminalKey===undefined || answer.TerminalKey===terminalKey) &&
        answer.PaymentId===undefined && answer.PaymentURL===undefined &&
        (answer.Payments===undefined || (Array.isArray(answer.Payments) && !answer.Payments.length));
      return missing
        ? passed('Т-Банк ответил на проверку нового номера заказа. Заказ и платёж в банке не создавались.')
        : failed('Т-Банк не подтвердил ожидаемый результат проверки тестового номера заказа.');
    }
    case 'paymentGateway': {
      if (env.TBANK_TRANSPORT==='direct') return skipped('Сайт подключён к банку напрямую.');
      if (!env.TBANK_GATEWAY_URL && !env.TBANK_GATEWAY_SECRET) return skipped('Отдельный платёжный шлюз не настроен.');
      const {gatewayUrl} = checkoutConfig(env as TBankEnv);
      if (!gatewayUrl) return failed('Проверьте адрес и настройки шлюза.');
      const reply = await providerRead(new URL('health',gatewayUrl));
      const expectedMode = env.TBANK_MODE==='live' ? 'live' : 'demo';
      return reply.status===200 && reply.data?.ok===true && reply.data.mode===expectedMode
        ? passed('Шлюз подтвердил готовность и выбранный режим подключения.')
        : failed('Шлюз не подтвердил готовность в настроенном режиме.');
    }
  }
}

async function checkStep(service: Service): Promise<CheckStep> {
  const label = systemNames[service];
  try { return {label,...await checkService(service)}; }
  catch { return {label,...failed('Проверка не завершилась. Проверьте настройки и соединение с сервисом.')}; }
}

export async function runSystemTest(target: SystemTest, actorId: string): Promise<CheckReport> {
  const services = Object.keys(systemNames).filter((key): key is Service=>
    key!=='all' && key!=='googleCalendar' && (target==='all'||target===key));
  const steps = await Promise.all(services.map(checkStep));
  const calendar=target==='googleCalendar'||target==='all';
  if(calendar){
    try { steps.push(...await runGoogleProbe()); }
    catch { steps.push({label:systemNames.googleCalendar,...failed('Проверка календаря прервалась. Проверьте подключение и повторите тест.')}); }
  }
  if (target==='all') {
    try { steps.push(...await runCheckoutProbe(actorId)); }
    catch { steps.push({label:'Цикл тестового заказа',...failed('Не удалось завершить проверку заказа и выдачи видео.')}); }
  }
  return {target, checkedAt:new Date().toISOString(), steps,
    ...(calendar?{reviewerReady:hasFulfillmentOperator()}:{})};
}
