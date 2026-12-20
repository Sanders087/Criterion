import {ApiError,requestJson} from '../lib/criterion/client-session';
import type {ServiceOrder} from '../lib/criterion/packages';
import {VIDEO_CHUNK_BYTES,VIDEO_MAX_BYTES} from '../lib/criterion/video-limits';

function mime(file:File){
  const type=file.type.split(';')[0].trim().toLowerCase();
  if(['video/mp4','video/quicktime','video/webm'].includes(type))return type;
  if(type==='video/x-m4v')return 'video/mp4';
  if(!type||type==='application/octet-stream'){
    if(/\.(mp4|m4v)$/i.test(file.name))return 'video/mp4';
    if(/\.mov$/i.test(file.name))return 'video/quicktime';
    if(/\.webm$/i.test(file.name))return 'video/webm';
  }
}

export function videoProblem(file:File){
  if(!mime(file)||!file.size)return 'Выберите непустое видео MP4, MOV или WebM.';
  if(file.size>VIDEO_MAX_BYTES)return 'Файл больше 128 МБ. Уменьшите размер видео или выберите другой файл.';
}

const json={'Content-Type':'application/json'};

export function videoTransfer(order:ServiceOrder,file:File){
  const url='/api/service-orders/'+encodeURIComponent(order.id)+'/video';
  const controller=new AbortController();
  const {signal}=controller;
  const timeout=(ms=60000)=>AbortSignal.any([signal,AbortSignal.timeout(ms)]);
  let uploadId:string|undefined,offset=0,finished=false;
  function cancel(){
    if(signal.aborted||finished)return;
    controller.abort();
    if(uploadId)void fetch(url,{method:'DELETE',headers:{'X-Upload-Id':uploadId},keepalive:true}).catch(()=>{});
  }
  async function send(progress:(bytes:number)=>void){
    signal.throwIfAborted();
    if(!uploadId){
      const session=await requestJson<{uploadId:string}>(url,{
        method:'POST',headers:json,signal:timeout(),
        body:JSON.stringify({size:file.size,type:mime(file),version:order.version,circle:true}),
      },'save');
      if(!session?.uploadId)throw new ApiError(0,'Не удалось начать загрузку. Повторите попытку.','CLIENT_RESPONSE_INVALID','save');
      uploadId=session.uploadId;
    }
    // A retry resumes at the first unacknowledged chunk, without creating a second upload.
    while(offset<file.size){
      signal.throwIfAborted();
      const end=Math.min(offset+VIDEO_CHUNK_BYTES,file.size);
      const headers={'Content-Type':'application/octet-stream','X-Upload-Id':uploadId,'X-Chunk-Index':String(offset/VIDEO_CHUNK_BYTES)};
      const part=()=>requestJson(url,{method:'PUT',headers,body:file.slice(offset,end),signal:timeout()},'save');
      try{await part();}
      catch(error){
        if(signal.aborted||!(error instanceof ApiError)||![0,408,502,503,504].includes(error.status))throw error;
        await part();
      }
      signal.throwIfAborted();
      offset=end;
      progress(offset);
    }
    // If the server's acknowledgement is lost, retry only this idempotent publication.
    const result=await requestJson<ServiceOrder>(url,{
      method:'PATCH',headers:json,body:JSON.stringify({uploadId}),signal:timeout(120000),
    },'save');
    if(!result?.videoFileReady||result.id!==order.id)throw new ApiError(0,'Не удалось подтвердить публикацию. Повторите отправку.','CLIENT_RESPONSE_INVALID','save');
    finished=true;
  }
  return {send,cancel};
}
