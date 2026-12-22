#!/usr/bin/env node
// `pnpm dev`: start the mock Govern server and the think service together.
// No real key is needed: with no ANYBIO_GOVERN_KEY the defaults below point
// the SDK at the mock, and with no ANTHROPIC_API_KEY the scripted model answers.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sdkDist = resolve(here, "../../dist/index.js");
if (!existsSync(sdkDist)) {
  console.error("The SDK is not built. Run `pnpm build` in the repository root first, then `pnpm dev` here.");
  process.exit(1);
}
if (existsSync(resolve(here, ".env"))) process.loadEnvFile(resolve(here, ".env"));

const unset = (name) => !process.env[name]?.trim();

if (unset("ANYBIO_GOVERN_KEY")) {
  process.env.ANYBIO_GOVERN_KEY = "gk_mock_local_only";
  if (unset("ANYBIO_GOVERN_BASE_URL")) process.env.ANYBIO_GOVERN_BASE_URL = "http://localhost:8787";
}
if (unset("GOVERN_MOCK_MODE")) process.env.GOVERN_MOCK_MODE = "enforce";
if (unset("GOVERN_MOCK_CLINICAL_RULES")) process.env.GOVERN_MOCK_CLINICAL_RULES = "true";
let generatedToken = false;
if (unset("THINK_SERVICE_TOKEN")) {
  process.env.THINK_SERVICE_TOKEN = randomBytes(24).toString("hex");
  generatedToken = true;
}

const baseUrl = process.env.ANYBIO_GOVERN_BASE_URL?.trim();
const useMock = baseUrl !== undefined && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(baseUrl);

const children = [];
const start = (label, command, args, env) => {
  const child = spawn(command, args, { stdio: "inherit", env, cwd: here });
  child.on("exit", (code) => {
    console.log(`${label} exited with ${code ?? "signal"}`);
    shutdown(code ?? 0);
  });
  children.push(child);
};

let stopping = false;
const shutdown = (code) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 300);
};
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

if (useMock) {
  const port = new URL(baseUrl).port || "8787";
  start("mock", process.execPath, [resolve(here, "../mock-server/server.mjs")], { ...process.env, PORT: port });
}
start("think", resolve(here, "node_modules/.bin/tsx"), ["src/main.ts"], process.env);

const thinkPort = process.env.THINK_PORT?.trim() || "8080";
console.log("");
console.log(`Govern:        ${useMock ? `mock at ${baseUrl} (mode ${process.env.GOVERN_MOCK_MODE})` : baseUrl ?? "the API"}`);
console.log(`Think service: http://localhost:${thinkPort}/v1/chat/completions/<conversation id>`);
if (generatedToken) {
  console.log("THINK_SERVICE_TOKEN was not set, so this run generated one. Set your own in .env to keep it across runs.");
  console.log(`  THINK_SERVICE_TOKEN=${process.env.THINK_SERVICE_TOKEN}`);
}
console.log("");
