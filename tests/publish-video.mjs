import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

// A short synthetic MP4 with sound. Exercise the same upload as the operator.
export async function publishVideoFile(app,id,version,headers){
  const path='https://criterion.test/api/service-orders/'+id+'/video';
  const file=await readFile(new URL('./fixtures/circle.mp4',import.meta.url));
  const json={...headers,'Content-Type':'application/json'};
  const start=await app.dispatchFetch(path,{method:'POST',headers:json,
    body:JSON.stringify({size:file.length,type:'video/mp4',version})});
  assert.equal(start.status,201);
  const {uploadId}=await start.json();
  const part=await app.dispatchFetch(path,{method:'PUT',body:file,headers:{
    ...headers,'Content-Type':'application/octet-stream','X-Upload-Id':uploadId,'X-Chunk-Index':'0',
  }});
  assert.equal(part.status,200);
  assert.equal((await part.json()).ok,true);
  const publish=await app.dispatchFetch(path,{method:'PATCH',headers:json,body:JSON.stringify({uploadId})});
  assert.equal(publish.status,200);
  return publish.json();
}
