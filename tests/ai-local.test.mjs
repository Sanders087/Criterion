import assert from 'node:assert/strict';
import test from 'node:test';
import { localArgs, localConfig, template } from '../scripts/ai-local.mjs';

const fake='sk-'+'fixture-only-'.repeat(3);
const withKey=template.replace('\nOPENAI_API_KEY=', '\nOPENAI_API_KEY='+fake);
const enabled=text=>text.replace('AI_CONTENT_ENABLED=false','AI_CONTENT_ENABLED=true');

test('Local AI configuration starts offline, rotates detector credentials and does not forward a disabled key',()=>{
  const first=localConfig(template);
  const second=localConfig(withKey);
  assert.equal(first.AI_CONTENT_ENABLED,'false');
  assert.ok(!('OPENAI_API_KEY' in second));
  assert.match(first.PII_ANALYZER_TOKEN,/^[a-f0-9]{64}$/);
  assert.notEqual(first.PII_ANALYZER_TOKEN,second.PII_ANALYZER_TOKEN);
  const args=localArgs(second);
  assert.ok(args.includes('127.0.0.1:3100:3000'));
  assert.ok(args.includes('--rm') && args.includes('--read-only'));
  assert.ok(args.some(x=>x.startsWith('/data:rw,')) && !args.includes('--mount'));
  assert.ok(!args.includes('OPENAI_API_KEY'));
  assert.ok(!args.join(' ').includes(second.PII_ANALYZER_TOKEN));
  assert.equal(second.TBANK_ENABLED,'false');
});

test('Live mode needs a separate key, forwards names only and forbids alternate integration settings',()=>{
  const live=localConfig(enabled(withKey));
  const args=localArgs(live);
  assert.equal(live.OPENAI_API_KEY,fake);
  assert.ok(args.includes('OPENAI_API_KEY'));
  assert.ok(!args.join(' ').includes(fake));
  assert.ok(!args.join(' ').includes(live.PII_ANALYZER_TOKEN));
  for (const bad of [enabled(template),enabled(template)+'OPENAI_API_KEY=wrong\n',
    template+'OPENAI_MODEL=unknown\n',template+'PORT=3101\n',template+'TBANK_ENABLED=true\n',
    template+'RESEND_API_KEY='+fake,withKey+'PII_ANALYZER_TOKEN='+fake,
    template+'AUTH_PUBLIC_URL=https://example.test\n',template+'NODE_OPTIONS=--version\n',
    template+'PII_ANALYZER_URL=https://example.test/analyze\n']) {
    assert.throws(()=>localConfig(bad),error=>!String(error).includes(fake));
  }
});
