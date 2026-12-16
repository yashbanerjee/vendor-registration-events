import { cpSync, existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const nextBin = require.resolve("next/dist/bin/next");
const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Next.js keeps a pre-set NODE_ENV. development/test/staging makes the
// pages 404 prerender import <Html> and fail the production build.
const result = spawnSync(process.execPath, [nextBin, "build"], {
  stdio: "inherit",
  env: { ...process.env, NODE_ENV: "production" },
  cwd: webRoot,
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
if (result.status) process.exit(result.status);

// Standalone output needs static + public beside server.js for Railway `npm start`.
const standaloneApp = path.join(webRoot, ".next", "standalone", "apps", "web");
const staticSrc = path.join(webRoot, ".next", "static");
const publicSrc = path.join(webRoot, "public");
if (existsSync(standaloneApp) && existsSync(staticSrc)) {
  const staticDest = path.join(standaloneApp, ".next", "static");
  mkdirSync(path.dirname(staticDest), { recursive: true });
  cpSync(staticSrc, staticDest, { recursive: true });
  if (existsSync(publicSrc)) {
    cpSync(publicSrc, path.join(standaloneApp, "public"), { recursive: true });
  }
  console.log("Copied static + public into standalone output.");
}

process.exit(0);
