// Mounted only by explicit local test commands. Never imported by the deployed app.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const endpoint='https://api.openai.com/v1/chat/completions';
const marker=/\[\[CRITERION_PII_[a-f0-9]{32}_[A-Z0-9_]+_\d+\]\]/g;
const normalize=s=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\d]/gu,'');
const sha256=s=>createHash('sha256').update(s).digest('hex');
const reject=()=>{throw new Error('LOCAL_AI_TRACE_REJECTED');};

export function checkBody(raw, secrets, expected=[]) {
  if(typeof raw!=='string' || /[\r\n]/.test(raw) || /sk-[a-zA-Z0-9_-]{20,}|Bearer\s+\S{8,}/i.test(raw) ||
      secrets.some(s=>s && raw.includes(s))) reject();
  const body=JSON.parse(raw);
  if(Object.keys(body).sort().join(',')!=='max_completion_tokens,messages,model,response_format' ||
      body.messages?.length!==2 || body.messages[0].role!=='system' || body.messages[1].role!=='user') reject();
  const data=JSON.parse(body.messages[1].content);
  const masked=JSON.stringify([body.messages[0].content,data]).replace(marker,' ');
  const visible=normalize(masked);
  if(expected.some(value=>visible.includes(normalize(value)))) reject();
  const flow=data.allowedFields?'interview':data.candidateDraft?'audit':data.requestedChange?'revision':
    data.expectedSections?'draft':'review';
  return {flow,sha256:sha256(raw),bytes:Buffer.byteLength(raw),tokens:new Set(raw.match(marker)).size};
}

export function tracedFetch(send,{secrets=[],expected=[],log,record,maxCalls=Infinity}) {
  let count=0;
  return async (input,init)=>{
    const url=input instanceof Request?input.url:String(input);
    if(url!==endpoint) return send(input,init);
    // Record the same UTF-8 bytes that are handed to fetch, after masking
    // and final policy checks. Never serialize Request, headers or env.
    const request=new Request(input,init);
    if(request.method!=='POST' || request.redirect!=='error' || count>=maxCalls) reject();
    const bytes=await request.clone().arrayBuffer();
    const raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    const info=checkBody(raw,secrets,expected);
    if(sha256(new Uint8Array(bytes))!==info.sha256 || (expected.length && !info.tokens)) reject();
    const id=String(++count).padStart(2,'0');
    record(id+'.request.json',raw);
    log('[Criterion OpenAI '+id+' '+info.flow+'] '+raw);
    const response=await send(request);
    const metadata={id,...info,http:response.status};
    if(response.ok) {
      try {
        const answer=await response.clone().json();
        const text=answer.choices?.[0]?.message?.content;
        if(typeof text==='string' && !secrets.some(s=>s && text.includes(s)) && !/sk-[a-zA-Z0-9_-]{20,}/.test(text)) {
          record(id+'.response.json',text);
        }
        metadata.model=answer.model;
        metadata.inputTokens=answer.usage?.prompt_tokens;
        metadata.outputTokens=answer.usage?.completion_tokens;
        metadata.finish=answer.choices?.[0]?.finish_reason;
      } catch { /* Let the real app validate a malformed response. */ }
    } else {
      try {
        const code=(await response.clone().json()).error?.code;
        if(['insufficient_quota','invalid_api_key','model_not_found','rate_limit_exceeded',
            'context_length_exceeded','unsupported_country_region_territory'].includes(code)) metadata.code=code;
      } catch { /* Do not store upstream error bodies. */ }
    }
    record(id+'.meta.json',JSON.stringify(metadata));
    log('[Criterion OpenAI result] '+JSON.stringify(metadata));
    return response;
  };
}

const mode=process.env.CRITERION_LOCAL_AI_TRACE;
if(mode) {
  if(!['fixture','manual'].includes(mode) || process.env.AUTH_PUBLIC_URL!=='http://localhost:3101' ||
      process.env.TBANK_ENABLED!=='false' || process.env.DATABASE_PATH!=='/data/criterion.sqlite') reject();
  const fixture=mode==='fixture';
  const expected=[];
  if(fixture) {
    const sample=JSON.parse(readFileSync('/local-check/office.json','utf8'));
    if(sample.syntheticOnly!==true || sample.sensitive.length!==25) reject();
    expected.push(...sample.sensitive.map(s=>s.text),'Смирнов','Кузнецова','Орлова','Тестовая','Примерная','Учебная');
  }
  const dir='/tmp/criterion-openai';
  if(fixture) mkdirSync(dir,{mode:0o700});
  globalThis.fetch=tracedFetch(globalThis.fetch.bind(globalThis),{
    secrets:[process.env.OPENAI_API_KEY,process.env.PII_ANALYZER_TOKEN],
    expected,maxCalls:fixture?6:Infinity,
    log:line=>console.log(line),
    record:(name,value)=>{if(fixture)writeFileSync(dir+'/'+name,value,{mode:0o600,flag:'wx'});},
  });
}
