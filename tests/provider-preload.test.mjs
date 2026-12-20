import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Socket } from 'node:net';
import http from 'node:http';
import https from 'node:https';

test('isolated test server blocks native HTTP and TLS before lookup, allows loopback',async t=>{
  const original=Socket.prototype.connect, fetchOriginal=globalThis.fetch;
  const before=process.listeners('message');
  t.after(()=>{
    Socket.prototype.connect=original;
    globalThis.fetch=fetchOriginal;
    for(const listener of process.listeners('message'))if(!before.includes(listener))process.off('message',listener);
  });
  // No real sockets, even if the guard is missing or regresses.
  const allowed=[];
  Socket.prototype.connect=function(options){
    allowed.push(options.host);
    throw new Error('test socket stub');
  };
  await import('./provider-preload.mjs');
  for(const client of [http,https]){
    for(const host of ['remote.invalid','127.0.0.1.invalid','192.0.2.1','2001:db8::1']){
      const request=()=>new Promise((resolve,reject)=>{
        client.get({hostname:host,agent:false},resolve).on('error',reject);
      });
      await assert.rejects(request,/Non-loopback connection blocked/);
    }
  }
  assert.deepEqual(allowed,[]);
  for(const args of [[8080,'localhost'],[{host:'127.0.0.1',port:8080}],[{host:'::1',port:8080}]])
    assert.throws(()=>new Socket().connect(...args),/test socket stub/);
  assert.deepEqual(allowed,['127.0.0.1','127.0.0.1','::1']);
});
