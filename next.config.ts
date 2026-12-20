import type { NextConfig } from 'next';
const config: NextConfig = {
  output: 'standalone',
  serverExternalPackages: ['pdfkit'],
  outputFileTracingIncludes: {
    '/api/service-orders/*/issue': ['./tests/fixtures/review-test.png'],
    '/api/admin/health/test': ['./tests/fixtures/order-video.webm'],
  },
  poweredByHeader: false,
  experimental: { cpus: 2 },
  async headers() {
    return [
      {source:'/:path*',headers:[{key:'Referrer-Policy',value:'no-referrer'}]},
      {source:'/admin/:path*',headers:[
      {key:'Content-Security-Policy',value:"frame-ancestors 'none'"},
      {key:'X-Frame-Options',value:'DENY'},
    ]}];
  },
};
export default config;
