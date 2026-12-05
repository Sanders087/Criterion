import type { NextConfig } from 'next';
const config: NextConfig = {
  output: 'standalone',
  outputFileTracingIncludes: {
    '/api/admin/health/test': ['./tests/fixtures/order-video.webm'],
  },
  poweredByHeader: false,
  experimental: { cpus: 2 },
  async headers() {
    return [{source:'/admin/:path*',headers:[
      {key:'Content-Security-Policy',value:"frame-ancestors 'none'"},
      {key:'X-Frame-Options',value:'DENY'},
    ]}];
  },
};
export default config;
