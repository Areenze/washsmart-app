import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        // Baseline hardening on every response (audit 2026-11-17).
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains",
          },
          {
            // Camera for QR scanning, geolocation for nearest-centre;
            // everything else off (audit 2026-12-27).
            key: "Permissions-Policy",
            value: "camera=(self), geolocation=(self), microphone=(), payment=(self)",
          },
          {
            // Report-only groundwork (audit 2026-12-27): sessions live
            // in localStorage, so a real CSP matters — but enforcing
            // one untested could break Paystack checkout / map tiles.
            // Promote to Content-Security-Policy after a browser pass
            // over checkout, maps and QR scan with this policy live.
            key: "Content-Security-Policy-Report-Only",
            value:
              "default-src 'self'; script-src 'self' 'unsafe-inline' https://js.paystack.co; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https://*.supabase.co wss://*.supabase.co https://api.paystack.co https://*.basemaps.cartocdn.com https://server.arcgisonline.com; frame-src https://checkout.paystack.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
          },
        ],
      },
      {
        // API responses (tokens, account names) are never cacheable.
        source: "/api/:path*",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        // The service worker must never be cached, or updates won't reach users.
        source: "/sw.js",
        headers: [
          {
            key: "Content-Type",
            value: "application/javascript; charset=utf-8",
          },
          {
            key: "Cache-Control",
            value: "no-cache, no-store, must-revalidate",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
