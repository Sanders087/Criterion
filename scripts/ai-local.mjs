// Local AI sandbox. Never import this file into the site or load Next's env files.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { approvedModel } from '../lib/criterion/ai-policy.ts';

const file = new URL('../.env.ai.local', import.meta.url);
export const template = [
  '# Только локальный Criterion. Не отправляйте этот файл и не добавляйте его в Git.',
  '# Вставьте ключ OpenAI API после знака равенства, без кавычек.',
  'OPENAI_API_KEY=',
  'OPENAI_MODEL=gpt-4.1',
  '# true разрешает платные запросы при запуске через --start. Проверки ключ не используют.',
  'AI_CONTENT_ENABLED=false',
  '',
  '# Контейнер доступен только на этом компьютере. База временная.',
  'AUTH_PUBLIC_URL=http://localhost:3100',
  'PORT=3000',
  'DATABASE_PATH=/data/criterion.sqlite',
  'PII_ANALYZER_URL=http://127.0.0.1:8100/analyze',
  '# Оставьте пустым. При запуске создаётся отдельный случайный токен локального детектора.',
  'PII_ANALYZER_TOKEN=',
  'TBANK_ENABLED=false',
  'LOG_LEVEL=info',
  '',
].join('\n');

export function localConfig(input) {
  const vars = parseEnv(input);
  const defaults = parseEnv(template);
  const fixed = ['AUTH_PUBLIC_URL','PORT','DATABASE_PATH','PII_ANALYZER_URL','TBANK_ENABLED','LOG_LEVEL'];
  if (Object.keys(vars).some(k => !Object.hasOwn(defaults,k)) ||
      fixed.some(k => vars[k] !== defaults[k]) || !approvedModel(vars.OPENAI_MODEL) ||
      !['true','false'].includes(vars.AI_CONTENT_ENABLED)) throw Error('config');
  if (vars.PII_ANALYZER_TOKEN && vars.PII_ANALYZER_TOKEN === vars.OPENAI_API_KEY) throw Error('token');
  if (vars.AI_CONTENT_ENABLED === 'true') {
    if (!/^sk-[A-Za-z0-9_-]{24,}$/.test(vars.OPENAI_API_KEY ?? '')) throw Error('key');
  } else {
    delete vars.OPENAI_API_KEY;
  }
  vars.PII_ANALYZER_TOKEN ||= randomBytes(32).toString('hex');
  if (!/^[\x21-\x7e]{32,256}$/.test(vars.PII_ANALYZER_TOKEN)) throw Error('token');
  return vars;
}

export function localArgs(vars) {
  return ['run','--rm','--pull=never','--name','criterion-ai-local',
    '--publish','127.0.0.1:3100:3000','--read-only','--tmpfs','/tmp:rw,nosuid,size=64m',
    '--tmpfs','/data:rw,nosuid,size=256m',
    ...Object.keys(vars).flatMap(name=>['--env',name]),'criterion:ai-local'];
}

// The preload exists only in the checkout. The default container, CI and
// production never load the observer. The fixture has no published ports.
export function traceLaunch(config, fixtureName) {
  const fixture=fixtureName!==undefined;
  if(fixture && !/^criterion-ai-check-[a-f0-9]{12}$/.test(fixtureName))throw Error('name');
  const vars={...config,AUTH_PUBLIC_URL:'http://localhost:3101',
    CRITERION_LOCAL_AI_TRACE:fixture?'fixture':'manual'};
  const args=localArgs(vars);
  args[args.indexOf('criterion-ai-local')]=fixtureName ?? 'criterion-ai-trace';
  if(fixture) args.splice(args.indexOf('--publish'),2);
  else args[args.indexOf('127.0.0.1:3100:3000')]='127.0.0.1:3101:3000';
  const image=args.pop();
  const mount=(file,target)=>args.push('--mount','type=bind,source='+
    fileURLToPath(new URL('../tests/'+file,import.meta.url))+',target=/local-check/'+target+',readonly');
  mount('local-openai-trace.mjs','trace.mjs');
  if(fixture) mount('fixtures/pii-office-services-case.json','office.json');
  args.push(image,'node','scripts/run-with-pii.mjs','--','node','--import',
    'file:///local-check/trace.mjs','scripts/start-site.mjs','server.js');
  return {vars,args};
}

function main(action) {
  if (action === '--init') {
    writeFileSync(file,template,{flag:'wx',mode:0o600});
    console.log('Создан .env.ai.local');
    return;
  }
  if (!['--check','--start','--trace'].includes(action)) throw Error('usage');
  if (!lstatSync(file).isFile()) throw Error('config');
  const vars = localConfig(readFileSync(file,'utf8'));
  console.log(vars.AI_CONTENT_ENABLED === 'true'
    ? 'ИИ включён. Запросы к OpenAI API могут быть платными.'
    : 'Внешняя генерация выключена.');
  if (action === '--check') {
    console.log('Формат настроек проверен локально. Запросов к OpenAI не было.');
    return;
  }
  const trace=action==='--trace';
  if(trace)console.log('Только вымышленные данные. Тела запросов появятся в журнале Docker.');
  const launch=trace?traceLaunch(vars):{vars,args:localArgs(vars)};
  console.log('Criterion на '+launch.vars.AUTH_PUBLIC_URL+'. Для остановки нажмите Ctrl+C. Временная база будет удалена.');
  // Forward names only. In particular a disabled key must not reach
  // the container even if the user's parent shell has one configured.
  const env = {...process.env,...launch.vars};
  if (vars.AI_CONTENT_ENABLED === 'false') delete env.OPENAI_API_KEY;
  const result = spawnSync('docker',launch.args,{stdio:'inherit',env});
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv[2] ?? '--check'); }
  catch (error) {
    const message = error?.code === 'EEXIST' ? 'Файл уже существует. Ничего не перезаписано.'
      : error?.code === 'ENOENT' ? 'Создайте настройки командой node scripts/ai-local.mjs --init'
      : error?.message === 'key' ? 'Проверьте поле OPENAI_API_KEY в .env.ai.local.'
      : 'Проверьте настройки .env.ai.local и команду --init, --check, --start или --trace.';
    console.error(message);
    process.exitCode = 1;
  }
}
