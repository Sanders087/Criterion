import https from 'node:https';
import { rootCertificates } from 'node:tls';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const allowed = new Set(['securepay.tinkoff.ru', 'rest-api-test.tinkoff.ru']);
let agent;
function bankAgent() {
  // Trust these certificates only for the allowlisted bank transport.
  return agent ??= new https.Agent({
    rejectUnauthorized: true,
    ca: [...rootCertificates, ...['russian_trusted_root_ca_pem.crt', 'russian_trusted_sub_ca_pem.crt', 'russian_trusted_sub_ca_2024_pem.crt'].map(name => readFileSync(join(process.cwd(), 'services/tbank-gateway/certs', name), 'utf8'))],
  });
}
export async function directBankFetch(input, init, request = https.request) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || !allowed.has(url.hostname) || url.port || url.username || url.password || url.search || url.hash || !/^\/v2\/(Init|GetState|CheckOrder|Cancel)$/.test(url.pathname) || init.method !== 'POST') throw new Error('Invalid direct bank destination');
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: init.headers, signal: init.signal, agent: bankAgent(), rejectUnauthorized: true }, res => {
      const chunks = []; let size = 0;
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('Bank response aborted')));
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 1048576) req.destroy(new Error('Bank response too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          // Redirects are returned, never followed. No upstream headers are needed.
          const status = res.statusCode || 502;
          resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status }));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(init.body);
  });
}
