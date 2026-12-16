import type { NextConfig } from "next";

/** Allow document uploads up to the API 1GB file cap (multipart overhead included). */
const UPLOAD_BODY_LIMIT = "1gb";

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  reactStrictMode: true,
  transpilePackages: ["@vmp/shared"],
  experimental: {
    // Next 15 buffers request bodies when middleware runs (default 10MB).
    // Keep this high so any path that still hits middleware does not truncate uploads.
    middlewareClientMaxBodySize: UPLOAD_BODY_LIMIT,
  },
  // Standalone / proxy body limit (Next 15.5+). Invalid keys are ignored and uploads fall back
  // to a tiny default, which causes Safari "Load failed" / aborted document POSTs.
  ...({ proxyClientMaxBodySize: UPLOAD_BODY_LIMIT } as object),
  // /api/v1 is handled by app/api/v1/[...path]/route.ts (streams uploads to the Nest API).
  // Do not also rewrite it here: Next's rewrite proxy was resetting large document uploads
  // (ECONNRESET / "Load failed") while the file had already been saved.
};

export default nextConfig;
