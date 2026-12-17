// Only call on the winning server write (creation of an account, document or
// new bank link). Reopening a page or reusing an existing link cannot emit it.
type Goal = 'registration_complete' | 'contract_created' | 'checkout_started';
const goals = new Set<Goal>(['registration_complete', 'contract_created', 'checkout_started']);
const origin = 'https://criterion.andreyvitko.com';
type Settings = { AUTH_PUBLIC_URL?:string; METRIKA_MEASUREMENT_TOKEN?:string };

export async function recordServerGoal(goal: Goal, clientId?: string,
  settings: Settings = { AUTH_PUBLIC_URL:process.env.AUTH_PUBLIC_URL, METRIKA_MEASUREMENT_TOKEN:process.env.METRIKA_MEASUREMENT_TOKEN },
  send = fetch) {
  const token = settings.METRIKA_MEASUREMENT_TOKEN?.trim();
  if (!goals.has(goal) || !token || ![origin,origin+'/'].includes(settings.AUTH_PUBLIC_URL ?? '') ||
      !clientId || !/^[1-9]\d{9,19}$/.test(clientId)) return;
  // Best effort, once. Never persist or replay ambiguous delivery and never
  // pass customer fields, contract IDs, payment links or request headers.
  try {
    const body = new URLSearchParams({tid:'114907959',cid:clientId,t:'event',ea:goal,dl:origin+'/',
      et:String(Math.floor(Date.now()/1000)),ms:token});
    const response = await send('https://mc.yandex.ru/collect', {
      method:'POST', body, redirect:'error', credentials:'omit', cache:'no-store',
      referrerPolicy:'no-referrer', signal:AbortSignal.timeout(2500),
    });
    await response.body?.cancel();
  } catch { /* Analytics must not change the result of an account or payment operation. */ }
}
