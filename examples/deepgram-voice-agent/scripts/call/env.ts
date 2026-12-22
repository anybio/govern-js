// The environment the scripts read, in one place: the call clients, and the
// local harness's choice of a running service.

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { text, thinkBudgetMs, type Env } from "../../src/env";
import { EXAMPLE_ROOT } from "../paths";

export { DEFAULT_THINK_BUDGET_MS, thinkBudgetMs } from "../../src/env";

/** Loads `.env` from the example's directory when it exists. A variable already set in the environment keeps its value. */
export function loadExampleEnv(): void {
  const file = resolve(EXAMPLE_ROOT, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

/**
 * The running service named by THINK_SERVICE_URL and THINK_SERVICE_TOKEN, or
 * undefined when THINK_SERVICE_URL is unset. Throws when the URL is set
 * without the token.
 */
export function configuredServiceTarget(env: Env = process.env): { url: string; token: string } | undefined {
  const url = text(env.THINK_SERVICE_URL);
  if (!url) return undefined;
  const token = text(env.THINK_SERVICE_TOKEN);
  if (!token) throw new Error("THINK_SERVICE_URL is set but THINK_SERVICE_TOKEN is not.");
  return { url: url.replace(/\/$/, ""), token };
}

export interface CallEnv {
  apiKey: string;
  /** THINK_PUBLIC_URL as given. */
  publicUrl: string;
  thinkToken: string;
  /** Where the clients read `GET /sessions/:id`: THINK_SERVICE_URL, else THINK_PUBLIC_URL. */
  serviceUrl: string;
  /** CALL_PATIENT_REF, or the fallback the client gives. */
  patientRef: (fallback: string) => string;
  /** CALL_PATIENT_VOICE, or the fallback the client gives. */
  voice: (fallback: string) => string;
  /** CALL_PAGE_PORT, default 8090. */
  pagePort: number;
  /** THINK_BUDGET_MS, default 2500: what the real-model invariants hold each turn to. */
  budgetMs: number;
}

/** What both call clients read. Exits with a usage message (status 2) when something required is missing or wrong. */
export function readCallEnv(env: Env = process.env): CallEnv {
  const apiKey = required(env, "DEEPGRAM_API_KEY", "the platform API key (it stays on this machine)");
  const publicUrl = required(env, "THINK_PUBLIC_URL", "the think service's public https:// origin");
  const thinkToken = required(env, "THINK_SERVICE_TOKEN", "the service's bearer token");
  const pagePort = Number(text(env.CALL_PAGE_PORT) ?? 8090);
  if (!Number.isInteger(pagePort) || pagePort <= 0 || pagePort > 65_535) fail("CALL_PAGE_PORT must be a port number.");
  let budgetMs: number;
  try {
    budgetMs = thinkBudgetMs(env);
  } catch (error) {
    fail((error as Error).message);
  }
  return {
    budgetMs,
    apiKey,
    publicUrl,
    thinkToken,
    serviceUrl: (text(env.THINK_SERVICE_URL) ?? publicUrl).replace(/\/$/, ""),
    patientRef: (fallback) => text(env.CALL_PATIENT_REF) ?? fallback,
    voice: (fallback) => text(env.CALL_PATIENT_VOICE) ?? fallback,
    pagePort,
  };
}

function required(env: Env, name: string, what: string): string {
  const value = text(env[name]);
  if (!value) fail(`${name} is not set: ${what}.`);
  return value;
}

export function fail(message: string): never {
  console.error(message);
  process.exit(2);
}
