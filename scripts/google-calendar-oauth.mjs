// Run once on the calendar owner's desktop. Not a route on the public site.
import {createHash,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const scopes=['calendar.events.owned','calendar.events.freebusy'].map(s=>'https://www.googleapis.com/auth/'+s);
const nonce=()=>randomBytes(32).toString('base64url');
const generic='Не удалось подключить календарь. Проверьте согласие, доступ и настройки Google Cloud.';
const field=value=>typeof value==='string'&&/^[\w.~/+=-]{1,2048}$/.test(value);
const validClient=client=>field(client?.client_id)&&client.client_id.endsWith('.apps.googleusercontent.com')&&field(client.client_secret);

// Keep state and PKCE verifier out of terminal logs. Only the local, single-use
// start address is displayed. The HTTP listener exists only during consent.
async function consent(clientId,verifier,present,timeout){
  const state=nonce(),start='/open/'+nonce();
  const server=createServer({requestTimeout:10000,headersTimeout:10000});
  let timer;
  try{
    return await new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(new Error(generic)),timeout);
      server.on('error',()=>reject(new Error(generic)));
      server.listen(0,'127.0.0.1',()=>{
        const host='127.0.0.1:'+server.address().port;
        const redirect='http://'+host;
        const auth=new URL('https://accounts.google.com/o/oauth2/v2/auth');
        auth.search=new URLSearchParams({
          client_id:clientId,redirect_uri:redirect,response_type:'code',access_type:'offline',
          prompt:'consent select_account',scope:scopes.join(' '),state,code_challenge_method:'S256',
          code_challenge:createHash('sha256').update(verifier).digest('base64url'),
        }).toString();
        let opened=false,finished=false;
        server.on('request',(req,res)=>{
          const headers={
            'Cache-Control':'no-store','Referrer-Policy':'no-referrer','Connection':'close',
            'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",
            'Content-Type':'text/plain; charset=utf-8','X-Content-Type-Options':'nosniff',
          };
          const invalid=()=>res.writeHead(400,headers).end('Недействительный запрос.');
          if(finished||req.method!=='GET'||req.headers.host!==host||req.socket.remoteAddress!=='127.0.0.1')
            return invalid();
          if(!opened&&req.url===start){
            opened=true;
            res.writeHead(302,{...headers,Location:auth.href}).end();
            return;
          }
          if(!opened||!req.url.startsWith('/?'))return invalid();
          const params=new URLSearchParams(req.url.slice(2));
          if(params.getAll('state').length!==1||params.get('state')!==state||
              (params.has('iss')&&(params.getAll('iss').length!==1||params.get('iss')!=='https://accounts.google.com')))
            return invalid();
          const code=params.get('code');
          if(!params.has('error')&&(params.getAll('code').length!==1||!code||code.length>4096))return invalid();
          finished=true;
          // Scrub the query string in the browser. The response never echoes
          // codes, provider errors, account details or other query parameters.
          const script='history.replaceState(null,"","/");';
          const hash=createHash('sha256').update(script).digest('base64');
          res.writeHead(200,{...headers,'Content-Type':'text/html; charset=utf-8',
            'Content-Security-Policy':headers['Content-Security-Policy']+"; script-src 'sha256-"+hash+"'"})
            .end('<script>'+script+'</script>Ответ получен. Вернитесь в терминал Criterion.',()=>{
              if(params.has('error'))reject(new Error(generic));
              else resolve({code,redirect});
            });
        });
        Promise.resolve().then(()=>present(redirect+start)).catch(()=>reject(new Error(generic)));
      });
    });
  }finally{
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

export async function authorizeCalendar(client,present,transport=fetch,timeout=180000){
  if(!validClient(client))throw new Error(generic);
  const verifier=nonce();
  const {code,redirect}=await consent(client.client_id,verifier,present,timeout);
  try{
    const response=await transport('https://oauth2.googleapis.com/token',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),cache:'no-store',
      body:new URLSearchParams({
        grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:redirect,
        client_id:client.client_id,client_secret:client.client_secret,
      }),
    });
    if(!response.ok)throw new Error(generic);
    const data=await response.json();
    const granted=new Set(String(data.scope??'').split(' '));
    if(!field(data.refresh_token)||!scopes.every(scope=>granted.has(scope)))throw new Error(generic);
    return data.refresh_token;
  }catch{throw new Error(generic);}
}

export async function saveCalendarEnv(client,token,directory=homedir()){
  if(!validClient(client)||!field(token))throw new Error(generic);
  // A new directory for every grant avoids overwriting earlier credentials.
  const folder=join(directory,'.criterion-calendar-'+randomBytes(10).toString('hex'));
  await mkdir(folder,{mode:0o700});
  if(process.platform==='win32'){
    // POSIX mode alone has no equivalent effect on Windows. Establish an
    // owner-only inheritable ACL before writing any secret. Fail closed.
    const system=join(process.env.SystemRoot,'System32');
    const run=promisify(execFile);
    const {stdout}=await run(join(system,'whoami.exe'),['/user','/fo','csv','/nh'],{windowsHide:true});
    const sid=stdout.match(/"(S-1-\d+(?:-\d+)+)"\s*$/)?.[1];
    if(!sid)throw new Error(generic);
    await run(join(system,'icacls.exe'),[folder,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F'],{windowsHide:true});
  }
  const file=join(folder,'.env.google-calendar');
  await writeFile(file,[
    'GOOGLE_CALENDAR_CLIENT_ID='+client.client_id,
    'GOOGLE_CALENDAR_CLIENT_SECRET='+client.client_secret,
    'GOOGLE_CALENDAR_REFRESH_TOKEN='+token,
    '',
  ].join('\n'),{flag:'wx',mode:0o600});
  return file;
}

async function main(){
  const source=process.argv[2];
  if(!source||process.argv.length!==3)throw new Error(generic);
  const client=JSON.parse(await readFile(source,'utf8')).installed;
  const token=await authorizeCalendar(client,link=>{
    console.log('Откройте ссылку один раз в браузере на этом компьютере в течение трёх минут. Войдите как владелец календаря.');
    console.log(link);
  });
  const result=await saveCalendarEnv(client,token);
  console.log('Параметры записаны в '+result+'. Не пересылайте файл и не добавляйте его в Git.');
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  main().catch(()=>{
    console.error(generic+' Нужен путь к JSON клиента Desktop app. См. docs/google-calendar.md.');
    process.exitCode=1;
  });
}
