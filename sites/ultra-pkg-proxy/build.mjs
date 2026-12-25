#!/usr/bin/env node
/**
 * Zero-dependency Build Output Specification v1 emitter for `sites/ultra-pkg-proxy/`.
 *
 * Reads `cloudflare.config.ts`, copies `src/*.mjs` into
 * `.cloudflare/output/v1/workers/default/bundle/`, and writes valid Build Output v1
 * `config.json` + `worker.config.json` so `cf deploy --prebuilt --profile personal`
 * deploys directly with zero Vite/Wrangler npm dependencies.
 *
 * Usage:
 *   node sites/ultra-pkg-proxy/build.mjs [--mode production|staging]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.join(HERE, "src");
const OUT_V1 = path.join(HERE, ".cloudflare/output/v1");
const WORKER_DIR = path.join(OUT_V1, "workers/default");
const BUNDLE_DIR = path.join(WORKER_DIR, "bundle");

let mode = "production";
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--mode" && i + 1 < argv.length) mode = argv[++i];
  else if (argv[i] === "-h" || argv[i] === "--help") {
    console.log("Usage: node sites/ultra-pkg-proxy/build.mjs [--mode production|staging]");
    process.exit(0);
  } else {
    throw new Error(`Unknown argument: ${argv[i]}`);
  }
}

if (mode !== "production" && mode !== "staging") {
  throw new Error(`Invalid --mode '${mode}' (expected production or staging)`);
}

const cfgMod = await import(pathToFileURL(path.join(HERE, "cloudflare.config.ts")).href);
const rawCfg = typeof cfgMod.default === "function" ? cfgMod.default({ mode, isPreview: mode === "staging" }) : cfgMod.default;

fs.rmSync(OUT_V1, { recursive: true, force: true });
fs.mkdirSync(BUNDLE_DIR, { recursive: true });

const srcFiles = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith(".mjs")).sort();
const modules = {};
let totalBytes = 0;
for (const f of srcFiles) {
  const srcPath = path.join(SRC_DIR, f);
  const dstPath = path.join(BUNDLE_DIR, f);
  fs.copyFileSync(srcPath, dstPath);
  totalBytes += fs.statSync(dstPath).size;
  modules[f] = { type: "esm" };
}

const rootConfig = {
  producer: { name: "ultra-pkg-proxy", version: "1.0.0" },
  settings: { accountId: rawCfg.accountId },
  buildContext: { isPreview: false, mode },
};
fs.writeFileSync(path.join(OUT_V1, "config.json"), JSON.stringify(rootConfig, null, 2) + "\n", "utf8");

const workerConfig = { ...rawCfg.worker };
delete workerConfig.entrypoint;
workerConfig.manifest = {
  type: "complete",
  mainModule: "index.mjs",
  modules,
};
fs.writeFileSync(path.join(WORKER_DIR, "worker.config.json"), JSON.stringify(workerConfig, null, 2) + "\n", "utf8");

console.log(
  `Built ultra-pkg-proxy (${mode}) -> .cloudflare/output/v1 (${srcFiles.length} ESM modules, ${totalBytes} B)`
);
