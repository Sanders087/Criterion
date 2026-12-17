import { diagnostic } from '../diagnostics.mjs';
import { protectRequest } from './privacy.ts';
import { trustedDetector, type PrivacyEnv } from './privacy-detector.ts';

export async function testPrivacySample(config: PrivacyEnv) {
  const email = 'quality@example.test', amount = '48 000 рублей';
  const original = {instruction:'Проверка маскирования.', data:{context:'Почта: '+email+'. Цена: '+amount+'.'}};
  const start = performance.now();
  let passed = false;
  try {
    const safe = await protectRequest(original, trustedDetector(config));
    const outbound = JSON.stringify(safe.payload.data);
    const sample = {
      masked: !outbound.includes(email),
      amountPreserved: outbound.includes(amount),
      restored: JSON.stringify(safe.restore(safe.payload)) === JSON.stringify(original),
    };
    passed = sample.masked && sample.amountPreserved && sample.restored;
    return sample;
  } finally {
    diagnostic('pii.sample_checked', { result: passed ? 'passed' : 'failed',
      durationMs: Math.round(performance.now() - start) }, passed ? 'info' : 'error');
  }
}
