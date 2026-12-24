import { NextResponse, type NextRequest } from 'next/server';
import { cleanLanding, cleanReferrer, publicOrigin } from './lib/criterion/landing-policy';

export function proxy(request: NextRequest) {
  const url = new URL(request.url);
  const guest = [publicOrigin,publicOrigin+'/'].includes(process.env.AUTH_PUBLIC_URL ?? '') &&
    !request.cookies.has('__Host-criterion_session') && cleanLanding(url) &&
    cleanReferrer(request.headers.get('referer') ?? '');
  const headers = new Headers(request.headers);
  // Render the nonce into Next's own inline bootstrap on every request.
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const scripts = ["'self'", "'nonce-"+nonce+"'"];
  if (process.env.NODE_ENV === 'development') scripts.push("'unsafe-eval'");
  if (guest) scripts.push('https://mc.yandex.ru');
  if (guest && !url.search) scripts.push('https://www.clarity.ms/tag/zvy6mfkhnv', 'https://scripts.clarity.ms');
  const policy = [
    "script-src "+scripts.join(' '), "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'",
    ...guest ? [] : ["connect-src 'self'", "img-src 'self' data: blob:", "frame-src 'none'",
      "form-action 'self'", "media-src 'self' blob:", "worker-src 'self' blob:"],
  ].join('; ');
  headers.set('Content-Security-Policy',policy);
  const response = NextResponse.next({request:{headers}});
  response.headers.set('Content-Security-Policy',policy);
  response.headers.set('Cache-Control','private, no-store');
  return response;
}

export const config = { matcher:['/', '/auth/:path*', '/admin/:path*', '/documents/:path*'] };
