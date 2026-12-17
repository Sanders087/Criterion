export const publicOrigin = 'https://criterion.andreyvitko.com';

export function cleanLanding(url: URL) {
  if (url.pathname !== '/' || url.hash) return false;
  const params = [...url.searchParams];
  return params.length === 0 || (params.length === 1 && params[0][0] === '_ym_debug' &&
    ['0','1','2'].includes(params[0][1]));
}

export function cleanReferrer(referrer: string) {
  if (!referrer) return true;
  try {
    const url = new URL(referrer);
    return ['https:','http:'].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash;
  } catch { return false; }
}
