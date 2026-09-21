/** @type {import('next').NextConfig} */

// Security headers (authorized assessment, 2026-09-21, finding 2). The
// dashboard shows caller names and numbers; before this it sent no
// framing, MIME, referrer or content-source policy at all, so any site
// could frame it and click-jack a signed-in client.
//
// CSP notes:
//   - script-src keeps 'unsafe-inline' because Next.js (app router, no
//     nonce plumbing) hydrates through inline scripts; the protections
//     that matter here are frame-ancestors 'none' (no framing, ever),
//     no third-party script HOSTS, object-src 'none', and form-action
//     'self'. A nonce-based CSP is the follow-up if we ever add third-
//     party scripts; today there are none.
//   - connect-src is the Supabase project origin only (auth + PostgREST
//     over fetch; no realtime, so no wss:).
//   - style-src 'unsafe-inline' covers React style attributes.
const SUPABASE_ORIGIN = "https://unxlqssqoubhtvkdrsll.supabase.co";
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  `connect-src 'self' ${SUPABASE_ORIGIN}`,
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "upgrade-insecure-requests",
].join("; ");

const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: CONTENT_SECURITY_POLICY },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

const nextConfig = {
  // Read-only dashboard: no images, no rewrites, nothing fancy.
  reactStrictMode: true,
  async headers() {
    return [{ source: "/(.*)", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
