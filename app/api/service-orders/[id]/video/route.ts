import { z } from 'zod';
import { orderActor } from '../../../../../lib/criterion/order-review';
import { apiDefaults, apiRoute, json, HttpError, readBody } from '../../../../../lib/criterion/server';
import { requireStaff } from '../../../../../lib/criterion/admin-access';
import { sameOrigin } from '../../../../../lib/criterion/request-security';
import { getServiceOrder, presentOrder } from '../../../../../lib/criterion/service-orders';
import { startVideo, cancelVideo, videoPart, savePart, publishVideo, readableVideo, legacyVideoDestination, videoStream } from '../../../../../lib/criterion/order-video-store';
import { checkVideoHeader, videoRange } from '../../../../../lib/criterion/order-video-format';
import { VIDEO_MAX_BYTES } from '../../../../../lib/criterion/video-limits';

type Context = { params:Promise<{id:string}> };
const path = '/api/service-orders/[id]/video';
const uploadId = z.string().uuid();
const upload = z.object({
  size:z.number().int().positive(), circle:z.literal(true).optional(), type:z.enum(['video/mp4','video/webm','video/quicktime']), version:z.number().int().nonnegative(),
}).strict();

async function operator(req: Request) {
  const account = await requireStaff('operator');
  if (!sameOrigin(req) || req.headers.get('sec-fetch-site') === 'cross-site') throw new HttpError(403, 'Запрос должен исходить из этого приложения.');
  return account.userId;
}

export const POST = apiRoute(path, async (req:Request, context:Context) => {
  const actor = await operator(req);
  const {size,type,version,circle} = upload.parse(await readBody(req));
  if (size > VIDEO_MAX_BYTES) throw new HttpError(413, 'Видео превышает допустимый размер.');
  const {id} = await context.params;
  return json({uploadId:startVideo(id,actor,version,size,type,circle)},201);
});

async function readPart(req:Request, expected:number) {
  const declared = req.headers.get('content-length');
  if (!req.body || req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream')
    throw new HttpError(415, 'Отправьте часть видео как двоичные данные.');
  if (declared !== null && Number(declared) !== expected)
    throw new HttpError(Number(declared)>expected?413:400, 'Размер части видео отличается от ожидаемого.');
  const buffer = new Uint8Array(expected);
  const reader = req.body.getReader();
  let length = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      if (value.length > expected-length) {
        await reader.cancel();
        throw new HttpError(413, 'Часть видео слишком велика.');
      }
      buffer.set(value,length);
      length += value.length;
    }
  } finally { reader.releaseLock(); }
  if (length !== expected) throw new HttpError(400, 'Часть видео передана не полностью.');
  return buffer;
}

export const PUT = apiRoute(path, async (req:Request, context:Context) => {
  const actor = await operator(req);
  const id = (await context.params).id;
  const session = uploadId.parse(req.headers.get('x-upload-id'));
  const rawIndex = req.headers.get('x-chunk-index') || '';
  if (!/^\d{1,4}$/.test(rawIndex)) throw new HttpError(400, 'Укажите номер части видео.');
  const index = Number(rawIndex);
  const part = videoPart(id,actor,session,index);
  const bytes = await readPart(req,part.length);
  if (index === 0) checkVideoHeader(bytes,part.mime);
  savePart(id,actor,session,index,bytes);
  return json({ok:true});
});

export const PATCH = apiRoute(path, async (req:Request, context:Context) => {
  const actor = await operator(req);
  const {uploadId:id} = z.object({uploadId}).strict().parse(await readBody(req));
  const orderId = (await context.params).id;
  await publishVideo(orderId,actor,id,()=>operator(req),req.signal);
  return json(presentOrder(getServiceOrder(orderId,actor,true),actor));
});

export const DELETE=apiRoute(path,async(req:Request,context:Context)=>{
  const actor=await operator(req);
  cancelVideo((await context.params).id,actor,uploadId.parse(req.headers.get('x-upload-id')));
  return json({ok:true});
});

async function play(req:Request, context:Context) {
  if ((req.headers.has('origin') && !sameOrigin(req)) || req.headers.get('sec-fetch-site') === 'cross-site')
    throw new HttpError(403, 'Откройте видео в личном кабинете.');
  const {id}=await context.params;
  const actor=await orderActor(req,id);
  const query=new URL(req.url).searchParams;
  if(query.has('link')){
    if(query.size!==1)throw new HttpError(404,'Видео недоступно.');
    const location=legacyVideoDestination(id,actor,query.get('link')!);
    return new Response(null,{status:302,headers:{
      Location:location,'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer',
      'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin',
    }});
  }
  const clip=query.get('clip');
  if(clip!==null&&(!uploadId.safeParse(clip).success||query.has('v')))throw new HttpError(404,'Видео недоступно.');
  const file = readableVideo(id,actor,clip);
  // A player can issue a later range without If-Range. Never splice a replacement into the old source.
  const sourceVersion = query.get('v');
  if (sourceVersion !== null && (!/^\d{1,15}$/.test(sourceVersion) ||
      Number(sourceVersion) < file.publishedVersion || Number(sourceVersion) > file.orderVersion)) {
    throw new HttpError(404, 'Запись обновилась. Откройте актуальную версию заказа.');
  }
  const etag = '"'+file.id+'"';
  const headers = new Headers({
    'Cache-Control':'private, no-store', 'Accept-Ranges':'bytes', ETag:etag, 'Content-Type':file.mime,
    'Content-Disposition':(query.get('download')==='1'?'attachment':'inline')+'; filename="Criterion-video.'+(file.mime==='video/mp4'?'mp4':'webm')+'"',
    'X-Content-Type-Options':'nosniff', 'Cross-Origin-Resource-Policy':'same-origin',
    'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",
  });
  const ifRange = req.headers.get('if-range');
  const rangeHeader = req.method !== 'GET' || (ifRange && ifRange !== etag) ? null : req.headers.get('range');
  const range = rangeHeader === null ? {start:0,end:file.size-1} : videoRange(rangeHeader,file.size);
  if (!range) {
    headers.set('Content-Range','bytes */'+file.size);
    headers.set('Content-Length','0');
    return new Response(null,{status:416,headers});
  }
  if (rangeHeader !== null) headers.set('Content-Range',`bytes ${range.start}-${range.end}/${file.size}`);
  headers.set('Content-Length',String(range.end-range.start+1));
  const body = req.method === 'HEAD' ? null : videoStream(file.id,range,()=>{
    if(readableVideo(id,actor,clip).id!==file.id)throw new HttpError(404,'Видео обновилось.');
  });
  return new Response(body,{status:rangeHeader === null ? 200 : 206,headers});
}

export const GET = apiRoute(path,play);
export const HEAD = apiRoute(path,play);
export const {OPTIONS} = apiDefaults(path,['GET','POST','PUT','PATCH','DELETE']);
