import { isIP, Socket } from 'node:net';

// Only loaded by the isolated test server. http(s).request, including direct
// bank transport, bypasses fetch. Stop TCP before DNS or a real connection.
const connect=Socket.prototype.connect;
Socket.prototype.connect=function(...args){
  // Node also calls connect with one already-normalized [options, callback].
  const [first,second,third]=Array.isArray(args[0])?args[0]:args;
  const options=typeof first==='object' ? first : {port:first,host:typeof second==='string'?second:undefined};
  const host=options.host??'localhost';
  const address=host==='localhost'?(options.family===6?'::1':'127.0.0.1'):host;
  if(options.path || !/^\d+$/.test(options.port) ||
      !(address==='::1'||(typeof address==='string'&&isIP(address)===4&&address.startsWith('127.'))))
    throw new Error('Non-loopback connection blocked in isolated server test');
  return connect.call(this,{...options,host:address},typeof second==='function'?second:third);
};

// Every outbound fetch must be mocked by the parent.
let nextId = 0;
const pending = new Map();
process.on('message', message => {
  if (message?.type !== 'fetch-result') return;
  const call = pending.get(message.id);
  if (!call) return;
  pending.delete(message.id); call.cleanup();
  if (message.timeout) call.reject(new DOMException('Test provider deadline', 'TimeoutError'));
  else if (message.error) call.reject(new Error(message.error));
  else call.resolve(new Response(message.body, { status: message.status, headers: message.headers }));
});
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init), id = ++nextId, body = await request.text();
  return new Promise((resolve, reject) => {
    const abort = () => finish(request.signal.reason);
    const timer = setTimeout(() => finish(new Error('Mock request timed out')), 10000);
    const cleanup = () => { clearTimeout(timer); request.signal.removeEventListener('abort', abort); };
    function finish(error) { pending.delete(id); cleanup(); reject(error); }
    if (request.signal.aborted) { abort(); return; }
    request.signal.addEventListener('abort', abort, { once: true });
    pending.set(id, { resolve, reject, cleanup });
    process.send({ type: 'fetch', id, url: request.url, method: request.method,
      headers: Object.fromEntries(request.headers), body });
  });
};
