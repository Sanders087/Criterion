import { protectRequest } from './privacy';
import { trustedDetector, type PrivacyEnv } from './privacy-detector';

export async function testPrivacySample(config: PrivacyEnv) {
  const email = 'quality@example.test', amount = '48 000 рублей';
  const original = {instruction:'Проверка маскирования.', data:{context:'Почта: '+email+'. Цена: '+amount+'.'}};
  const safe = await protectRequest(original, trustedDetector(config));
  const outbound = JSON.stringify(safe.payload.data);
  return {
    masked: !outbound.includes(email),
    amountPreserved: outbound.includes(amount),
    restored: JSON.stringify(safe.restore(safe.payload)) === JSON.stringify(original),
  };
}
