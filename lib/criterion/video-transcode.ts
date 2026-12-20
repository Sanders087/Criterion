import {spawn} from 'node:child_process';
import {mkdtemp,open,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HttpError} from './app-error';
import {VIDEO_MAX_SECONDS} from './video-limits';
import type {VideoMime} from './order-video-format';

const maxOutput=32*1024*1024;
const invalid=()=>new HttpError(422,'Не удалось прочитать видео со звуком. Проверьте файл или запишите видео заново.');
const tooLong=()=>new HttpError(422,'Длительность видео не должна превышать 90 секунд.');
const failed=()=>new HttpError(503,'Не удалось обработать видео. Повторите отправку позже.');
let active=0;

// Measure decoded samples and frames, including recordings without container
// duration. The independent measurement output never applies a time cut.
function encode(input:string,output:string,mime:VideoMime,signal?:AbortSignal){
  return new Promise<number>((resolve,reject)=>{
    const map=['-map','0:V:0','-map','0:a:0'];
    const child=spawn('ffmpeg',[
      '-nostdin','-hide_banner','-loglevel','error','-xerror','-max_alloc','134217728',
      '-protocol_whitelist','file','-max_streams','12','-max_pixels','9000000',
      '-filter_threads','1','-threads','2','-f',mime==='video/webm'?'matroska':'mov',
      ...(mime==='video/webm'?[]:['-enable_drefs','0']),'-i',input,
      ...map,'-threads','1','-vf','scale=8:8','-fps_mode','passthrough','-enc_time_base:v','filter',
      '-ac','1','-c:v','rawvideo','-c:a','pcm_s16le','-f','framecrc','pipe:1',
      ...map,'-map_metadata','-1','-map_chapters','-1','-threads','2',
      '-vf',"fps=25,scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1",
      '-c:v','libx264','-preset','veryfast','-crf','23','-maxrate','1800k','-bufsize','3600k','-pix_fmt','yuv420p',
      '-c:a','aac','-ac','1','-ar','48000','-b:a','96k','-movflags','+faststart',
      '-t',String(VIDEO_MAX_SECONDS),'-fs',String(maxOutput),'-f','mp4',output,
    ],{
      windowsHide:true,stdio:['ignore','pipe','pipe'],
      env:{NODE_ENV:'production',PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:tmpdir(),TMP:tmpdir(),LANG:'C'},
    });
    let pending='',error:HttpError|undefined,bytes=0;
    const units=[0,0],ends=[0,0],frames=[0,0];
    let audible=false;
    const stop=(e:HttpError)=>{error??=e;if(!child.killed)child.kill('SIGKILL');};
    const cancel=()=>stop(new HttpError(409,'Загрузка отменена.'));
    const timer=setTimeout(()=>stop(failed()),120000);
    signal?.addEventListener('abort',cancel,{once:true});
    if(signal?.aborted)cancel();
    child.once('error',()=>stop(failed()));
    // Decoder messages can contain user-controlled metadata. Never log or return them.
    child.stderr.on('data',()=>stop(invalid()));
    child.stdout.setEncoding('ascii');
    child.stdout.on('data',(data:string)=>{
      bytes+=data.length;
      if(bytes>4*1024*1024)return stop(invalid());
      const lines=(pending+data).split('\n');
      pending=lines.pop()!;
      for(const line of lines){
        if(error)return;
        const tb=/^#tb ([01]): (\d+)\/(\d+)/.exec(line);
        if(tb){units[Number(tb[1])]=Number(tb[2])/Number(tb[3]);continue;}
        if(!/^[01],/.test(line))continue;
        // framecrc: stream, DTS, PTS, frame duration, bytes, checksum.
        const fields=line.split(',');
        const i=Number(fields[0]),pts=Number(fields[2]),duration=Number(fields[3]);
        if(!units[i]||!Number.isSafeInteger(pts)||!Number.isSafeInteger(duration)||duration<0)return stop(invalid());
        const end=(pts+duration)*units[i];
        if(end>VIDEO_MAX_SECONDS+1e-7)return stop(tooLong());
        ends[i]=Math.max(ends[i],end);
        frames[i]++;
        if(i===1&&Number(fields[5])>0)audible=true;
      }
    });
    child.once('close',code=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      if(error)return reject(error);
      if(code!==0||!frames[0]||!frames[1]||!audible||ends.some(end=>end<=0))return reject(invalid());
      resolve(Math.round(Math.max(...ends)*1000));
    });
  });
}

// Work outside SQLite transactions. No API credentials, network protocols,
// original filenames or browser-supplied FFmpeg options reach the decoder.
export async function transcodeCircle(parts:Iterable<Uint8Array>,mime:VideoMime,signal?:AbortSignal){
  if(active>=2)throw new HttpError(503,'Сейчас обрабатываются другие записи. Повторите отправку чуть позже.');
  active++;
  let dir:string|undefined;
  try {
    dir=await mkdtemp(join(tmpdir(),'criterion-clip-'));
    const input=join(dir,'source'),output=join(dir,'clip.mp4');
    const file=await open(input,'wx',0o600);
    try{
      for(const part of parts){
        if(signal?.aborted)throw new HttpError(409,'Загрузка отменена.');
        await file.writeFile(part);
      }
    }finally{await file.close();}
    const durationMs=await encode(input,output,mime,signal);
    const {size}=await stat(output);
    if(!size||size>=maxOutput)throw invalid();
    const bytes=await readFile(output);
    if(bytes.toString('latin1',4,8)!=='ftyp'||!bytes.includes('vide')||!bytes.includes('soun'))throw invalid();
    return {durationMs,bytes};
  }catch(error){
    if(error instanceof HttpError)throw error;
    throw failed();
  }finally{
    active--;
    if(dir)await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
}
