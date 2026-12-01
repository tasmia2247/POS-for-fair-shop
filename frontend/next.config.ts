import type { NextConfig } from "next";

// The browser only ever talks to this Next.js origin; /api/v1 is proxied to the NestJS
// API. Auth cookies therefore stay first-party (HttpOnly, SameSite=Lax) and the API
// does not need to be reachable from client machines.
const API_URL = process.env.API_URL ?? "http://127.0.0.1:4000";

const nextConfig: NextConfig = {
  // A second build directory can be chosen for trying a build beside the running one
  // (NEXT_DIST_DIR=.next-sandbox next build); the app itself always runs from .next.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  experimental: {
    // Every page of this back-office app is behind sign-in and intentionally renders only
    // once the session is known, so "instant navigation" validation is opt-in per segment
    // (export const instant = true) rather than implied for all pages.
    instantInsights: { validationLevel: "manual-warning" },
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async rewrites() {
    return [{ source: "/api/v1/:path*", destination: `${API_URL}/api/v1/:path*` }];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
