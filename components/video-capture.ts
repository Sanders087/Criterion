import {VIDEO_MAX_BYTES,VIDEO_MAX_SECONDS} from '../lib/criterion/video-limits';

type Capture = {
  started:(stream:MediaStream,stop:()=>void)=>void;
  tick:(seconds:number)=>void;
  finishing:()=>void;
  ready:(file:File,seconds:number)=>void;
  failed:(message:string)=>void;
};

function makeRecorder(stream:MediaStream){
  // Android Chromium commonly records VP8/Opus and iOS Safari records H.264/AAC.
  const formats=['video/webm;codecs=vp8,opus','video/mp4;codecs=avc1.42E01E,mp4a.40.2','video/mp4','video/webm'];
  for(const mimeType of formats){
    if(!MediaRecorder.isTypeSupported?.(mimeType))continue;
    try{return new MediaRecorder(stream,{mimeType,videoBitsPerSecond:2_000_000,audioBitsPerSecond:96_000});}
    catch{/* Some devices report support for encoders that are temporarily unavailable. */}
  }
  return new MediaRecorder(stream);
}

function permissionError(error:unknown){
  if(error instanceof DOMException){
    if(error.name==='NotAllowedError'||error.name==='SecurityError')
      return 'Разрешите доступ к камере и микрофону в настройках браузера или загрузите готовое видео.';
    if(error.name==='NotFoundError')return 'Для записи нужны камера и микрофон. Проверьте устройства или выберите готовое видео.';
    if(error.name==='NotReadableError')return 'Не удалось включить камеру или микрофон. Закройте другие программы, которые их используют.';
  }
  return 'Не удалось начать запись. Проверьте камеру и микрофон или выберите готовое видео.';
}

export async function captureVideo(signal:AbortSignal,ui:Capture){
  if(!navigator.mediaDevices?.getUserMedia||typeof MediaRecorder==='undefined'){
    ui.failed('Запись недоступна в этом браузере. Откройте сайт по HTTPS в другом браузере или загрузите готовое видео.');
    return;
  }
  let stream:MediaStream;
  try{
    stream=await navigator.mediaDevices.getUserMedia({
      audio:true,video:{facingMode:{ideal:'user'},width:{ideal:720},height:{ideal:720},frameRate:{ideal:25,max:30}},
    });
  }catch(error){
    if(!signal.aborted)ui.failed(permissionError(error));
    return;
  }

  const tracks=stream.getTracks();
  const shutDown=()=>tracks.forEach(track=>track.stop());
  // A permission prompt can resolve after cancellation, navigation or a second attempt.
  if(signal.aborted){shutDown();return;}
  if(!stream.getAudioTracks().length||!stream.getVideoTracks().length||tracks.some(t=>t.readyState!=='live')){
    shutDown();ui.failed('Для видеокружка нужны изображение и звук. Проверьте камеру и микрофон.');
    return;
  }

  const parts:Blob[]=[];
  let recorder:MediaRecorder|undefined,interval:number|undefined,deadline:number|undefined;
  let start=0,bytes=0,seconds=0,stopping=false,disposed=false;

  function clear(){
    window.clearInterval(interval);
    window.clearTimeout(deadline);
    for(const track of tracks)track.removeEventListener('ended',interrupted);
    document.removeEventListener('visibilitychange',visibility);
  }
  function dispose(){
    if(disposed)return;
    disposed=true;
    clear();
    signal.removeEventListener('abort',dispose);
    if(recorder){
      recorder.ondataavailable=recorder.onstop=recorder.onerror=null;
      if(recorder.state!=='inactive')recorder.stop();
    }
    shutDown();
    parts.length=0;
  }
  function fail(message:string){
    if(disposed)return;
    dispose();
    if(!signal.aborted)ui.failed(message);
  }
  function interrupted(){fail('Запись прервалась. Проверьте камеру и микрофон и попробуйте ещё раз.');}
  function visibility(){if(document.hidden)stop();}
  function stop(){
    if(stopping||disposed||!recorder)return;
    stopping=true;
    seconds=Math.ceil((performance.now()-start)/1000);
    clear();
    ui.finishing();
    // Receive the encoder's final dataavailable event before assembling the file.
    try{recorder.stop();shutDown();}catch{interrupted();return;}
    deadline=window.setTimeout(interrupted,10000);
  }
  try{
    recorder=makeRecorder(stream);
    signal.addEventListener('abort',dispose,{once:true});
    for(const track of tracks)track.addEventListener('ended',interrupted);
    recorder.onerror=interrupted;
    recorder.ondataavailable=event=>{
      if(!event.data.size||disposed)return;
      bytes+=event.data.size;
      if(bytes>VIDEO_MAX_BYTES){fail('Запись больше 128 МБ. Запишите короткое видео.');return;}
      parts.push(event.data);
    };
    recorder.onstop=()=>{
      if(disposed)return;
      if(!stopping||!parts.length){interrupted();return;}
      const type=(parts[0].type||recorder?.mimeType||'').split(';')[0].trim().toLowerCase();
      const file=new File(parts,type==='video/mp4'?'review.mp4':'review.webm',{type});
      dispose();
      if(!signal.aborted)ui.ready(file,seconds);
    };
    start=performance.now();
    recorder.start(1000);
    // Leave room for the last encoded audio packet. The server validates the actual media.
    deadline=window.setTimeout(stop,VIDEO_MAX_SECONDS*1000-400);
    interval=window.setInterval(()=>ui.tick(Math.floor((performance.now()-start)/1000)),200);
    document.addEventListener('visibilitychange',visibility);
    ui.started(stream,stop);
    if(document.hidden)stop();
  }catch(error){fail(permissionError(error));}
}
