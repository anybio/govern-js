// The platform's endpoints the call clients use, the health check before a
// call, and the think service's session view and log. Every function takes
// its `fetch`, so the tests run with no network. Nothing here loads the
// service or the SDK.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import type { CloseReport, EndReason } from "../../src/close";
import type { DecisionView, EndedBy, EndStatus } from "../../src/sessions";
import type { TurnSummary } from "../../src/think";
import { BYTES_PER_SAMPLE, pcmFromSpeech } from "./audio";

/** The Voice Agent API websocket. */
export const AGENT_URL = "wss://agent.deepgram.com/v1/agent/converse";
/** Text-to-speech, one request per text. */
export const SPEAK_URL = "https://api.deepgram.com/v1/speak";
/** Short-lived tokens for a client that must not hold the API key. Needs a key with the Member role or higher. */
export const GRANT_URL = "https://api.deepgram.com/v1/auth/grant";

/**
 * Websocket subprotocols that carry a credential, for clients that cannot
 * set an `Authorization` header (a browser's WebSocket cannot). The platform
 * documents `token` followed by the API key; `bearer` followed by a token
 * from the grant endpoint is the form its own browser client uses.
 */
export const apiKeyProtocols = (apiKey: string): string[] => ["token", apiKey];
export const accessTokenProtocols = (accessToken: string): string[] => ["bearer", accessToken];

/** The voice that speaks the patient's lines. Another voice than the agent's, so the saved audio is easy to tell apart. */
export const DEFAULT_PATIENT_VOICE = "aura-2-orion-en";

export interface SpeechRequest {
  text: string;
  voice: string;
  sampleRate: number;
}

export function speechCacheKey(request: SpeechRequest): string {
  return createHash("sha256")
    .update(JSON.stringify({ voice: request.voice, encoding: "linear16", sample_rate: request.sampleRate, text: request.text }))
    .digest("hex");
}

/**
 * The linear16 samples for one line, synthesised once and cached under
 * `cacheDir`: a second run of the same line at the same rate and voice reads
 * the file and spends nothing.
 */
export async function synthesise(
  request: SpeechRequest,
  options: { apiKey: string; cacheDir: string; fetch?: typeof fetch },
): Promise<{ pcm: Uint8Array; cached: boolean; file: string }> {
  const file = resolve(options.cacheDir, `${speechCacheKey(request)}.pcm`);
  if (existsSync(file)) {
    const pcm = new Uint8Array(readFileSync(file));
    // A cached file is written whole and renamed into place, so it is whole
    // or absent; a file of no whole samples is not trusted all the same.
    if (pcm.length > 0 && pcm.length % BYTES_PER_SAMPLE === 0) return { pcm, cached: true, file };
  }
  const url = new URL(SPEAK_URL);
  url.searchParams.set("model", request.voice);
  url.searchParams.set("encoding", "linear16");
  url.searchParams.set("sample_rate", String(request.sampleRate));
  url.searchParams.set("container", "none");
  url.searchParams.set("mip_opt_out", "true");
  const response = await (options.fetch ?? fetch)(url, {
    method: "POST",
    headers: { authorization: `Token ${options.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ text: request.text }),
  });
  if (!response.ok) throw new Error(`text-to-speech answered ${response.status}: ${await errorSummary(response)}`);
  const pcm = pcmFromSpeech(new Uint8Array(await response.arrayBuffer()));
  if (pcm.length === 0) throw new Error("text-to-speech returned no audio");
  mkdirSync(options.cacheDir, { recursive: true });
  // A write that does not finish leaves only the temporary file behind.
  const partial = `${file}.${process.pid}.tmp`;
  writeFileSync(partial, pcm);
  renameSync(partial, file);
  return { pcm, cached: false, file };
}

export class GrantRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(
      status === 401 || status === 403
        ? `The grant endpoint refused the API key (${status}${code ? ` ${code}` : ""}). Minting a token needs a key with the Member role or higher.`
        : `The grant endpoint answered ${status}${code ? ` ${code}` : ""}.`,
    );
  }
}

/** A short-lived token for the browser. The API key is sent only to the platform, from this machine. */
export async function mintAccessToken(
  options: { apiKey: string; ttlSeconds?: number; fetch?: typeof fetch },
): Promise<{ accessToken: string; expiresIn: number | null }> {
  const response = await (options.fetch ?? fetch)(GRANT_URL, {
    method: "POST",
    headers: { authorization: `Token ${options.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ ttl_seconds: options.ttlSeconds ?? 30 }),
  });
  const body = (await response.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown; err_code?: unknown; category?: unknown } | null;
  if (!response.ok) {
    const code = typeof body?.err_code === "string" ? body.err_code : typeof body?.category === "string" ? body.category : null;
    throw new GrantRefused(response.status, code);
  }
  if (typeof body?.access_token !== "string" || body.access_token === "") throw new Error("The grant endpoint returned no access_token.");
  return { accessToken: body.access_token, expiresIn: typeof body.expires_in === "number" ? body.expires_in : null };
}

/** How long the pre-call health check waits before it gives up. */
export const HEALTH_TIMEOUT_MS = 10_000;

/**
 * Checks `https://<host>/healthz` before any credit is spent. Returns null
 * when it answers 200, otherwise what went wrong; a host that never answers
 * is given up on after `timeoutMs`.
 */
export async function checkHealth(host: string, options: { timeoutMs?: number; fetch?: typeof fetch } = {}): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? HEALTH_TIMEOUT_MS;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(`https://${host}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") return `https://${host}/healthz did not answer within ${timeoutMs / 1000} s`;
    return `https://${host}/healthz could not be reached (${error instanceof Error ? error.message : String(error)})`;
  }
  // The answer is the status; the body is not read, and failing to discard it changes nothing.
  response.body?.cancel().catch(() => {});
  return response.ok ? null : `https://${host}/healthz answered ${response.status}`;
}

/** `GET /sessions/:id` on the think service: ids, decision codes and timings, never text. */
export interface SessionView {
  conversationId: string;
  ended: boolean;
  /** Why the session ended: the patient was routed to a person, or automation is paused for them; null while it has not. */
  endedBy: EndedBy | null;
  turns: number;
  lastDecision: TurnSummary | null;
  /** Every decision the service made in the conversation, by patient turn, with what replaced each. */
  decisions: DecisionView[];
  /** The reason the conversation's end was recorded with, once the API has it; null before. */
  endReason: EndReason | null;
  /** Where the end stands; null until the client reported the close. */
  endStatus: EndStatus | null;
}

/** What `POST /sessions/:id/close` answers. */
export interface EndView {
  conversationId: string;
  endReason: EndReason | null;
  endStatus: EndStatus | null;
}

/**
 * Tells the service the agent session closed, and how. The service records
 * the conversation's end once, and answers with it after the API has. Null
 * when the service never saw the conversation (404: the call closed before
 * the patient's first turn reached it). Throws on any other status.
 */
export async function reportClose(
  target: { url: string; token: string },
  conversationId: string,
  report: CloseReport,
  fetchImpl: typeof fetch = fetch,
): Promise<EndView | null> {
  const response = await fetchImpl(`${target.url.replace(/\/$/, "")}/sessions/${encodeURIComponent(conversationId)}/close`, {
    method: "POST",
    headers: { authorization: `Bearer ${target.token}`, "content-type": "application/json" },
    body: JSON.stringify(report),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`POST /sessions/:id/close answered ${response.status}`);
  return (await response.json()) as EndView;
}

/** The session, or null before the service has seen the conversation (404). Throws on any other status. */
export async function sessionView(
  target: { url: string; token: string },
  conversationId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SessionView | null> {
  const response = await fetchImpl(`${target.url.replace(/\/$/, "")}/sessions/${encodeURIComponent(conversationId)}`, {
    headers: { authorization: `Bearer ${target.token}` },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GET /sessions answered ${response.status}`);
  return (await response.json()) as SessionView;
}

/** One `turn` line of the service's JSON log, for one conversation. */
export interface ServiceTurnLine {
  event: string;
  turnId: string | null;
  /** The service's turn number: from the line, or read from the turn id (`<conversation>:<turn>:<hash>`). */
  turn: number | null;
  path: string | null;
  written: boolean | null;
  totalMs: number | null;
}

/**
 * The service's log lines for one conversation, from a file of the JSON
 * lines it prints (for example `pnpm dev | tee results/service.log`). The
 * log carries ids, decisions, reason codes and latencies only.
 */
export function serviceLogLines(logText: string, conversationId: string): ServiceTurnLine[] {
  const lines: ServiceTurnLine[] = [];
  for (const text of logText.split("\n")) {
    const trimmed = text.trim();
    if (!trimmed.startsWith("{")) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.conversation_id !== conversationId || typeof entry.event !== "string") continue;
    const latency = entry.latency_ms as { total?: unknown } | undefined;
    const turnId = typeof entry.turn_id === "string" ? entry.turn_id : null;
    const fromId = turnId?.startsWith(`${conversationId}:`) ? Number(turnId.slice(conversationId.length + 1).split(":")[0]) : NaN;
    lines.push({
      event: entry.event,
      turnId,
      turn: typeof entry.turn === "number" ? entry.turn : Number.isInteger(fromId) ? fromId : null,
      path: typeof entry.path === "string" ? entry.path : null,
      written: typeof entry.written === "boolean" ? entry.written : null,
      totalMs: typeof latency?.total === "number" ? latency.total : null,
    });
  }
  return lines;
}

async function errorSummary(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { err_code?: unknown; err_msg?: unknown; category?: unknown; message?: unknown };
    const parts = [body.err_code ?? body.category, body.err_msg ?? body.message].filter((part) => typeof part === "string");
    if (parts.length > 0) return parts.join(" ");
  } catch {
    // not JSON
  }
  return text.slice(0, 200);
}
