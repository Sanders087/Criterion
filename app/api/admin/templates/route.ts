import { z } from 'zod';
import { requireStaff, recordAdminAction } from '../../../../lib/criterion/admin-access';
import { adminSections, publishTemplate, templateKind, templateView } from '../../../../lib/criterion/admin-templates';
import { apiDefaults, apiRoute, HttpError, json, readBody, runtime } from '../../../../lib/criterion/server';
import { sameOrigin } from '../../../../lib/criterion/request-security';
import { checkLimit } from '../../../../lib/criterion/rate-limit';
import { makeContract, EMPTY_MATERIALS } from '../../../../lib/criterion/domain';
import { generate } from '../../../../lib/criterion/ai';
import { protectRequest } from '../../../../lib/criterion/privacy';
import { trustedDetector } from '../../../../lib/criterion/privacy-detector';

const path = '/api/admin/templates';
export const GET = apiRoute(path, async (req:Request) => {
  await requireStaff('admin');
  const params=new URL(req.url).searchParams;
  const kind=templateKind.parse(params.get('kind') ?? 'services');
  const version=z.coerce.number().int().min(0).optional().parse(params.get('version') ?? undefined);
  return json(templateView(kind,version));
});
export const PUT = apiRoute(path, async (req:Request) => {
  const user=await requireStaff('admin');
  if (!sameOrigin(req)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const input=z.object({kind:templateKind,expected:z.number().int().nonnegative(),sections:adminSections}).strict().parse(await readBody(req));
  return json(publishTemplate(input.kind,input.expected,input.sections,user.userId));
});
export const POST = apiRoute(path, async (req:Request) => {
  const user=await requireStaff('admin');
  if (!sameOrigin(req)) throw new HttpError(403,'Запрос должен исходить из этого приложения.');
  const input=z.discriminatedUnion('action',[
    z.object({action:z.literal('pii')}).strict(),
    z.object({action:z.literal('generate'),kind:templateKind,sections:adminSections}).strict(),
  ]).parse(await readBody(req));
  await checkLimit('admin-quality:'+user.userId,'admin_quality',8,60000,Date.now(),true);
  recordAdminAction(user.userId,'quality.'+input.action,input.action==='pii'?'synthetic':input.kind);
  if (input.action==='pii') {
    const email='quality@example.test', amount='48 000 рублей';
    const original={instruction:'Проверка маскирования.',data:{context:'Почта: '+email+'. Цена: '+amount+'.'}};
    const safe=await protectRequest(original,trustedDetector(runtime()));
    const outbound=JSON.stringify(safe.payload.data);
    return json({masked:!outbound.includes(email),amountPreserved:outbound.includes(amount),
      restored:JSON.stringify(safe.restore(safe.payload))===JSON.stringify(original)});
  }
  const doc=makeContract(input.kind,'ai');
  doc.facts={partyA:'Тестовая сторона А',partyB:'Тестовая сторона Б',price:'48 000 рублей',term:'30 календарных дней'};
  const result=await generate(runtime(),doc,{...EMPTY_MATERIALS,template:JSON.stringify(input.sections)});
  const body=result.sections.map(s=>s.content).join(' ');
  return json({sections:result.sections,issues:result.issues,priceFound:/48[\s\u00a0]*000/.test(body),termFound:/30\s+календарн/i.test(body)});
});
export const {HEAD,PATCH,DELETE,OPTIONS}=apiDefaults(path,['GET','PUT','POST']);
