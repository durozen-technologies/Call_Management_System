import { readFileSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

/**
 * The project keeps ONE root environment file (<project>/.env). Next.js only reads env files from this folder, so copy the
 * browser-visible NEXT_PUBLIC_* values from the root file here. Nothing else is copied: database, JWT and storage secrets never
 * enter the frontend process. A value already set (shell or frontend/.env.local) is never overridden.
 */
function loadPublicEnvFromRoot(): void {
  try {
    const text = readFileSync(path.resolve(process.cwd(), "..", ".env"), "utf8").replace(/^﻿/, "");
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(NEXT_PUBLIC_[A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      const key = match?.[1];
      const value = match?.[2];
      if (key !== undefined && value !== undefined && process.env[key] === undefined) {
        process.env[key] = value.replace(/^["']|["']$/g, "");
      }
    }
  } catch {
    // No root .env: frontend/.env.local (if present) still applies.
  }
}
loadPublicEnvFromRoot();

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async rewrites() {
    const internalBackend = process.env.INTERNAL_BACKEND_URL || "http://aicall-intel-backend:4000";
    const internalStorage = process.env.INTERNAL_STORAGE_URL || "http://aicall-intel-rustfs:9000";
    return [
      {
        source: "/api/:path*",
        destination: `${internalBackend}/api/:path*`,
      },
      {
        source: "/health",
        destination: `${internalBackend}/health`,
      },
      {
        source: "/storage/:path*",
        destination: `${internalStorage}/:path*`,
      },
    ];
  },
};

export default nextConfig;
