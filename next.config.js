// What a page may load, and from where. The site's own files, the database
// (Supabase), Google's font files, and the QR images Xaman makes. Nothing may
// put the site in a frame, and no form may post anywhere else.
const dev = process.env.NODE_ENV !== 'production'
let supabaseOrigin = ''
try { supabaseOrigin = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).origin } catch { /* not set at build time */ }
const supabaseSources = [supabaseOrigin, supabaseOrigin.replace(/^http/, 'ws'), 'https://*.supabase.co', 'wss://*.supabase.co'].filter(Boolean).join(' ')
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  `img-src 'self' data: blob: ${supabaseOrigin} https://*.supabase.co https://xumm.app https://*.xumm.app https://*.xaman.app`.replace(/\s+/g, ' '),
  `connect-src 'self' ${supabaseSources}${dev ? ' ws://localhost:* ws://127.0.0.1:*' : ''}`,
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')
const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
]

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }]
  },
  experimental: {
    // Next.js 14 key (renamed to serverExternalPackages in v15)
    //
    // xrpl v5 / ripple-keypairs v3 / @xrplf/isomorphic ship CJS builds that
    // require() @noble/* and @scure/* packages, which went pure-ESM in v2.x.
    //
    // THE FIX: Node.js 22.12+ made require() of synchronous ES modules stable.
    // All @noble/* and @scure/* packages are synchronous (no top-level await),
    // so they load fine when Node.js 22 is the runtime.
    //
    // We keep xrpl and deps as EXTERNAL (not bundled) so webpack doesn't touch
    // them. Node.js 22 then loads them at runtime with require() of ESM working.
    serverComponentsExternalPackages: [
      'xrpl',
      'ripple-keypairs',
      'ripple-address-codec',
      'ripple-binary-codec',
      '@xrplf/isomorphic',
      '@noble/hashes',
      '@noble/curves',
      '@scure/base',
      '@scure/bip32',
      '@scure/bip39',
      'ws',
      'bufferutil',
      'utf-8-validate',
    ],
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.supabase.co',
      },
    ],
  },
}

module.exports = nextConfig
