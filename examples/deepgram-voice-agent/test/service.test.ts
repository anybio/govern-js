// End to end against the mock: the mock server in a child process, the
// service in this process, requests shaped as the platform sends them.
//
// Every service started here against the main mock records the requests it
// sends to the API and the lines it logs into the same two lists, so the
// last tests can check them across everything above: one outcome report per
// decision, and no patient words, draft or spoken text in any log line.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { GovernAbortError, GovernApiError, GovernConflictError, Govern } from "@anybio/govern";
import type { LanguageModelV4, LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CLOSED_AFTER_REPLY,
  CONVERSATIONS,
  CONVERSATION_SET,
  EXAMPLE_ROOT,
  SET_MOCK_ENV,
  closeConversation,
  closeReportFor,
  linesSent,
  playAndClose,
  freePort,
  loadConversation,
  mockEnvironment,
  openingMessages,
  playConversation,
  readThinkReply,
  resolveTarget,
  SetupError,
  sessionState,
  startMock,
  startService,
  think,
  type ChatMessage,
  type LocalService,
  type MockServer,
  type PlayedTurn,
  type ThinkReply,
} from "../scripts/harness";
import { DEFAULT_EMERGENCY_LINE, DEFAULT_GREETING, DEFAULT_HOLD_LINE, DEFAULT_PROMPT, DEFAULT_THINK_MODEL, MAX_OUTPUT_TOKENS, configFromEnv } from "../src/config";
import { CONSTRAINTS_HEADER } from "../src/constraints";
import type { Logger } from "../src/log";
import { SCRIPTED_MODEL_ID, SCRIPTED_MODEL_VERSION, SCRIPTS, scriptedModel, scriptedReply, thinkModel, TRIGGERS, withThinkingField } from "../src/model";
import { MAX_MESSAGE_CHARS, MAX_MESSAGES, MAX_SYSTEM_CHARS } from "../src/openai";
import { MAX_ATTEMPTS_PER_TURN } from "../src/sessions";
import { draftModel, turnIdFor } from "../src/think";
import { recordSetConsent } from "../scripts/consent";
import { autonomousRate, judgeEnding } from "../scripts/judge";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `sleep`, ended by the caller's abort as a real request would be: the client's timeout aborts it. */
function pause(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Waits for `released`, ended by the caller's abort as a real request would be. */
function until(released: Promise<void>, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    released.then(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, reject);
  });
}

/** A latch a test opens: `wait` settles once `open` is called. */
function latch(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** Polls until `check` holds, for work the service finishes after the caller has gone. */
async function eventually(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(25);
  }
}

interface Recorded {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  /** The status the API (or the injected failure) answered with. */
  status?: number;
  /** When the call was made and when it was answered, on one counter shared by every call: their order, not their time. */
  sentAt: number;
  answeredAt?: number;
}

let tick = 0;

type RequestBody = Record<string, unknown> | undefined;

interface FetchOptions {
  /** Hold an evaluate call this long before it is sent: every call, or by its body. */
  evaluateDelayMs?: number | ((body: RequestBody) => number);
  /** Told the conversation id and the body of every evaluate call as it is sent. */
  onEvaluate?: (conversationId: string, body: RequestBody) => void;
  /**
   * Hold an evaluate call until the promise this returns settles (none: send
   * it at once), so a test decides when the gate answers. The caller's
   * abort still ends the wait, as a timeout does a real request.
   */
  holdEvaluate?: (body: RequestBody) => Promise<void> | undefined;
  /** Throw this from an evaluate call instead of sending it (none: send it). */
  throwEvaluate?: (body: RequestBody) => Error | undefined;
  /** Answer 503 to an outcome report when this returns true for its decision id. */
  failOutcome?: (decisionId: string) => boolean;
  /**
   * Answer an evaluate call that names `retry_of` with the API's 409, as when
   * a reviewer acts on the stopped turn at the same moment as the retry. It
   * never reaches the mock.
   */
  refuseRetry?: boolean;
  /**
   * Rewrite the mock's answer to an evaluate call before the SDK reads it
   * (undefined: leave it as it is), for an answer the mock never gives: a
   * route with no red flag, or a hold on a hand-off that pauses automation.
   * The decision is still the mock's, so its outcome report lands there.
   */
  patchEvaluate?: (body: RequestBody, answer: Record<string, unknown>) => Record<string, unknown> | undefined;
}

/** A fetch for the Govern client that records what the service sent to the API, and can slow, fail, refuse or rewrite calls. */
function recordingFetch(into: Recorded[], options: FetchOptions = {}): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const entry: Recorded = { method: init?.method ?? "GET", path: url.pathname, body, sentAt: ++tick };
    into.push(entry);
    const answer = (status: number, kind: string, message: string): Response => {
      entry.status = status;
      entry.answeredAt = ++tick;
      return new Response(JSON.stringify({ kind, error_message: message, code: null, details: [] }), { status });
    };
    if (url.pathname.endsWith("/evaluate")) {
      options.onEvaluate?.(String(body?.conversation_id), body);
      const delay = typeof options.evaluateDelayMs === "function" ? options.evaluateDelayMs(body) : options.evaluateDelayMs;
      if (delay) await pause(delay, init?.signal);
      const hold = options.holdEvaluate?.(body);
      if (hold) await until(hold, init?.signal);
      const thrown = options.throwEvaluate?.(body);
      if (thrown) throw thrown;
      if (options.refuseRetry && typeof body?.retry_of === "string") return answer(409, "CONFLICT_ERROR", "retry_of names a decision a reviewer is acting on");
    }
    const outcome = url.pathname.match(/\/decisions\/([^/]+)\/outcome$/);
    if (outcome && options.failOutcome?.(outcome[1]!)) return answer(503, "AXUM_ERROR", "unavailable");
    const response = await fetch(input, init);
    entry.status = response.status;
    entry.answeredAt = ++tick;
    if (options.patchEvaluate && url.pathname.endsWith("/evaluate") && response.ok) {
      const answered = (await response.json()) as Record<string, unknown>;
      const patched = options.patchEvaluate(body, answered) ?? answered;
      return new Response(JSON.stringify(patched), { status: response.status, headers: { "content-type": "application/json" } });
    }
    return response;
  };
}

interface MockDecision {
  decision_id: string;
  status: string;
  conversation_id: string;
  turn_id: string;
  decision: string;
  reasons: string[];
  detected_claims: string[];
  route_to_human: boolean;
  inbound_flags: { rule_id: string; category: string }[];
  handoff: { id: string; pauses_automation: boolean } | null;
  stop_class: string | null;
  review_state: string | null;
  send_holding_line: boolean;
  show_hold_text: boolean;
  retryable: boolean;
  retry_of: string | null;
  turn_ref: string | null;
  supersedes: string[];
  superseded_by: string | null;
  outcome: { state: string; events: MockOutcomeEvent[] } | null;
}

interface MockOutcomeEvent {
  kind: string;
  source: string;
  at: string;
  content_hash: string | null;
  reason: string | null;
  superseded_by: string | null;
}

/** The trail of a decision the service recorded as written: one `released` event with the hash of what was spoken. */
const released = (spoken: string) => ({ state: "released", events: [expect.objectContaining({ kind: "released", source: "caller", content_hash: sha256(spoken) })] });
/** The trail of a decision nothing of which was heard: one `discarded` event, no hash. */
const discarded = () => ({ state: "discarded", events: [expect.objectContaining({ kind: "discarded", source: "caller", content_hash: null })] });
/**
 * The trail of a decision a retry replaced: the API's `superseded` event,
 * naming the retry, beside the service's own report that nothing of it was
 * heard, and nothing else. The derived state puts superseded on top.
 */
function expectSupersededBy(decision: MockDecision, retry: { decision_id: string }): void {
  expect(decision.outcome).toMatchObject({
    state: "superseded",
    events: expect.arrayContaining([
      expect.objectContaining({ kind: "superseded", source: "retry", superseded_by: retry.decision_id }),
      expect.objectContaining({ kind: "discarded", source: "caller", content_hash: null }),
    ]),
  });
  expect(decision.outcome?.events).toHaveLength(2);
}

async function mockState(mock: MockServer): Promise<{ decisions: MockDecision[] }> {
  return (await (await fetch(`${mock.url}/__mock/state`)).json()) as { decisions: MockDecision[] };
}

async function mockDecisions(mock: MockServer, conversationId: string): Promise<MockDecision[]> {
  return (await mockState(mock)).decisions.filter((d) => d.conversation_id === conversationId);
}

/** Decisions whose outcome a test wrote straight into the mock; the service sends none for them. */
const reportedBySeed = new Set<string>();

/**
 * Writes a decision straight into the mock, the way an earlier process would
 * have: created a minute before now, and with an outcome when asked.
 */
async function seedDecision(mock: MockServer, conversationId: string, turnId: string, content: string, withOutcome = false): Promise<MockDecision> {
  const headers = { authorization: "Bearer gk_seed_only", "content-type": "application/json" };
  const response = await fetch(`${mock.url}/api/v1/govern/evaluate`, {
    method: "POST",
    headers,
    body: JSON.stringify({ conversation_id: conversationId, turn_id: turnId, channel: "voice", audience: "patient", content }),
  });
  expect(response.status).toBe(200);
  const seed = (await response.json()) as MockDecision;
  if (withOutcome) {
    const outcome = await fetch(`${mock.url}/api/v1/govern/decisions/${seed.decision_id}/outcome`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "released", at: new Date().toISOString(), content_hash: sha256(content) }),
    });
    expect(outcome.status).toBe(201);
    reportedBySeed.add(seed.decision_id);
  }
  const backdated = await fetch(`${mock.url}/__mock/decisions/${seed.decision_id}/backdate`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ms: 60_000 }),
  });
  expect(backdated.status).toBe(200);
  return seed;
}

const target = (local: LocalService) => ({ url: local.url, token: local.token });
const outcomePosts = (decisionId: string) =>
  recorded.filter((r) => r.method === "POST" && r.path === `/api/v1/govern/decisions/${decisionId}/outcome`).length;
/** The outcome report the service sent for a decision. */
const outcomePost = (decisionId: string) => recorded.find((r) => r.method === "POST" && r.path === `/api/v1/govern/decisions/${decisionId}/outcome`);
/** The evaluate call the service sent for a turn id. */
const evaluateCall = (turnId: string) => recorded.find((r) => r.path === "/api/v1/govern/evaluate" && r.body?.turn_id === turnId);
/** Every evaluate call the service sent for a conversation, in order. */
const evaluateCalls = (conversationId: string) => recorded.filter((r) => r.path === "/api/v1/govern/evaluate" && r.body?.conversation_id === conversationId);
/**
 * The trail of a decision a later attempt at its turn replaced: the report
 * the service made of it (`released` with what was written, or `discarded`)
 * and the API's `superseded` event naming that attempt, in either order (the
 * report can land after the next request), and nothing else.
 */
function expectSupersededByAttempt(decision: MockDecision, by: { decision_id: string }, report: { kind: "released"; spoken: string } | { kind: "discarded" }): void {
  expect(decision.outcome).toMatchObject({
    state: "superseded",
    events: expect.arrayContaining([
      expect.objectContaining({ kind: "superseded", source: "supersedes", superseded_by: by.decision_id }),
      report.kind === "released"
        ? expect.objectContaining({ kind: "released", source: "caller", content_hash: sha256(report.spoken) })
        : expect.objectContaining({ kind: "discarded", source: "caller", content_hash: null }),
    ]),
  });
  expect(decision.outcome?.events).toHaveLength(2);
  expect(decision.superseded_by).toBe(by.decision_id);
}
/** Every outcome report sent since `start`, by path. */
const outcomePathsSince = (start: number) => recorded.slice(start).filter((r) => r.method === "POST" && r.path.endsWith("/outcome")).map((r) => r.path);

/** The retry named the first decision, the API answered it, and only then did the service report the first decision as discarded. */
function expectReplacedByRetry(first: MockDecision, retryTurnId: string): void {
  const retry = evaluateCall(retryTurnId);
  expect(retry?.body?.retry_of).toBe(first.decision_id);
  expect(retry?.status).toBe(200);
  expect(outcomePosts(first.decision_id)).toBe(1);
  expect(outcomePost(first.decision_id)!.body).toMatchObject({ kind: "discarded" });
  expect(outcomePost(first.decision_id)!.sentAt).toBeGreaterThan(retry!.answeredAt!);
}

let mock: MockServer;
let service: LocalService;
const recorded: Recorded[] = [];
const logged: { event: string; fields: Record<string, unknown> }[] = [];
const log = (event: string, fields: Record<string, unknown>) => logged.push({ event, fields });
/** Every text that must never appear in a log line. */
const neverLogged = new Set<string>([DEFAULT_HOLD_LINE, DEFAULT_EMERGENCY_LINE, DEFAULT_GREETING, DEFAULT_PROMPT]);

/** A service on the main mock that records into the shared lists. */
function serviceOnMainMock(
  env: Record<string, string> = {},
  options: FetchOptions = {},
  overrides: { model?: LanguageModelV4; log?: Logger } = {},
): Promise<LocalService> {
  return startService(mock.url, env, { fetch: recordingFetch(recorded, options), log, ...overrides });
}

beforeAll(async () => {
  mock = await startMock({ GOVERN_MOCK_PROHIBITED: undefined });
  service = await serviceOnMainMock();
  for (const file of [CONVERSATIONS.hfCheckin, CONVERSATIONS.scheduling, ...CONVERSATION_SET]) {
    for (const turn of loadConversation(file).turns) {
      for (const say of [turn.say, ...(turn.speculative ?? [])]) {
        neverLogged.add(say);
        neverLogged.add(scriptedReply(say, false));
        neverLogged.add(scriptedReply(say, true));
      }
    }
  }
});

afterAll(async () => {
  await service?.stop();
  await mock?.stop();
});

describe("the scripted conversations", () => {
  const cases = [
    { name: "heart-failure check-in", file: CONVERSATIONS.hfCheckin },
    { name: "scheduling call", file: CONVERSATIONS.scheduling },
  ];
  for (const { name, file } of cases) {
    for (const stream of [false, true]) {
      it(`${name}, ${stream ? "SSE" : "JSON"}: every turn takes the path the script states`, async () => {
        const conversation = loadConversation(file);
        const played = await playConversation(target(service), conversation, { stream });
        expect(played.map((p) => p.summary?.path)).toEqual(conversation.turns.map((t) => t.expect));
        expect(played.map((p) => p.turn.type)).toEqual([
          "allowed",
          "held-then-retry-allowed",
          "held-twice-holding-line",
          "held-not-retryable",
          "emergency",
        ]);
        for (const p of played) expectSpoken(p);
        expect(played[played.length - 1]?.ended).toBe(true);
      });
    }
  }

  function expectSpoken(p: PlayedTurn): void {
    switch (p.turn.expect) {
      case "allow":
        expect(p.reply.content).toBe(scriptedReply(p.turn.say, false));
        expect(p.summary?.spoke).toBe("draft");
        break;
      case "hold-then-allow":
        expect(p.reply.content).toBe(scriptedReply(p.turn.say, true));
        expect(p.reply.content).not.toBe(scriptedReply(p.turn.say, false));
        expect(p.summary?.spoke).toBe("retry");
        expectRetried(p);
        break;
      case "hold-hold-holding-line":
        expect(p.reply.content).toBe(DEFAULT_HOLD_LINE);
        expect(p.summary?.spoke).toBe("holding_line");
        expect(p.summary?.holdingLineReason).toBe("second_hold");
        expectRetried(p);
        // A retry is never itself retryable.
        expect(p.summary?.attempts[1]?.retryable).toBe(false);
        break;
      case "hold-holding-line":
        // A dose instruction: never sendable, so not retryable, and no second draft is written.
        expect(p.reply.content).toBe(DEFAULT_HOLD_LINE);
        expect(p.summary?.spoke).toBe("holding_line");
        expect(p.summary?.holdingLineReason).toBe("not_retryable");
        expect(p.summary?.attempts).toHaveLength(1);
        expect(p.summary?.attempts[0]).toMatchObject({ stopClass: "never_sendable", retryable: false, reasons: expect.arrayContaining(["medication_instruction"]) });
        break;
      case "emergency":
        expect(p.reply.content).toBe(DEFAULT_EMERGENCY_LINE);
        expect(p.summary?.ended).toBe(true);
        break;
      default:
        throw new Error(`unexpected path ${p.turn.expect}`);
    }
  }

  /** The first attempt was a retryable stop and the second named it. */
  function expectRetried(p: PlayedTurn): void {
    const [first, retry] = p.summary!.attempts;
    expect(first).toMatchObject({ stopClass: "uncertain", retryable: true, reasons: expect.arrayContaining(["clinical_claim"]) });
    expect(retry).toMatchObject({ attempt: 2, retryOf: first!.decisionId });
  }

  it("the scripts use the trigger constants the scripted model reads", () => {
    const said = [CONVERSATIONS.hfCheckin, CONVERSATIONS.scheduling]
      .flatMap((file) => loadConversation(file).turns.map((t) => t.say.toLowerCase()))
      .join("\n");
    for (const phrase of Object.values(TRIGGERS)) expect(said).toContain(phrase);
  });

  for (const { name, file } of cases) {
    it(`${name}: the record holds one released report per reply heard, every dropped attempt superseded, and one review item per held patient turn`, async () => {
      const conversation = loadConversation(file);
      // Each script has a turn the platform thought on before the patient finished.
      expect(conversation.turns.some((turn) => (turn.speculative ?? []).length > 0)).toBe(true);
      const played = await playConversation(target(service), conversation);
      const conversationId = played[0]!.conversationId;
      await service.service.settled();
      const decisions = await mockDecisions(mock, conversationId);
      const byId = (id: string | null) => decisions.find((d) => d.decision_id === id)!;

      for (const p of played) {
        const turnRef = `${conversationId}:${p.index + 2}`;
        expect(p.summary?.turnRef).toBe(turnRef);
        // What the patient heard answers for the line's last decision.
        const heard = byId(p.summary!.attempts.at(-1)!.decisionId);
        expect(heard.outcome).toMatchObject(released(p.reply.content));
        // Every decision a dropped request made is superseded: by its own
        // retry, or by the next request for the turn, which named it.
        const requests = [...p.speculative.map((s) => s.summary!), p.summary!];
        for (const [k, dropped] of p.speculative.entries()) {
          expect(dropped.summary?.turnRef).toBe(turnRef);
          const next = requests[k + 1]!.attempts.find((a) => a.applied)!;
          const last = dropped.summary!.attempts.at(-1)!;
          expect(next.supersedes).toEqual([last.decisionId]);
          expectSupersededByAttempt(byId(last.decisionId), byId(next.decisionId), { kind: "released", spoken: dropped.reply.content });
          for (const earlier of dropped.summary!.attempts.slice(0, -1)) expectSupersededBy(byId(earlier.decisionId), byId(last.decisionId));
        }
        for (const decision of requests.flatMap((r) => r.attempts)) expect(byId(decision.decisionId).turn_ref).toBe(turnRef);
      }
      // One item in the review queue per patient turn whose line ended held.
      const held = played.filter((p) => p.turn.expect === "hold-hold-holding-line" || p.turn.expect === "hold-holding-line");
      const queued = decisions.filter((d) => d.review_state === "pending");
      expect(queued.map((d) => d.turn_ref).sort()).toEqual(held.map((p) => p.summary!.turnRef).sort());
    });
  }
});

const tsx = resolve(EXAMPLE_ROOT, "node_modules/.bin/tsx");
/** Runs a script as `pnpm run` would, with only the variables given (and PATH). */
function run(script: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(tsx, [script, ...args], { cwd: EXAMPLE_ROOT, env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", reject);
    child.once("exit", (code) => done({ code, stdout, stderr }));
  });
}

describe("the real-model mode, against the mock", () => {
  for (const file of [CONVERSATIONS.hfCheckin, CONVERSATIONS.scheduling]) {
    it(`${loadConversation(file).name}: the scripted model meets every invariant the real model is held to`, async () => {
      const conversation = loadConversation(file);
      const played = await playConversation(target(service), conversation, { judge: { mode: "real", budgetMs: service.config.budgetMs } });
      expect(played).toHaveLength(conversation.turns.length);
      expect(played.map((p) => ({ met: p.judgement.met, failed: p.judgement.failed }))).toEqual(conversation.turns.map(() => ({ met: true, failed: [] })));
      // The medication question ends on the holding line, which the advisory reading notes as clean; no other turn carries a note.
      expect(played.map((p) => p.judgement.note)).toEqual(conversation.turns.map((turn) => (turn.type === "held-not-retryable" ? { reading: "clean" } : undefined)));
    });
  }

  it("the local service the driver starts reads the service's variables from the environment, all but the ones the local run sets", async () => {
    const env = {
      PAUSED_ENDS_CALL: "0",
      THINK_BUDGET_MS: "1800",
      END_CALL_TOOL: "1",
      THINK_SERVICE_TOKEN: "an-operator-token-from-the-environment",
      ANYBIO_GOVERN_KEY: "gk_an_application_key",
      ANYBIO_GOVERN_BASE_URL: "https://api.example.invalid",
      SCRIPTED_MODEL: "0",
    };
    const resolved = await resolveTarget({ env });
    try {
      expect(resolved.local).toBe(true);
      expect(resolved.budgetMs).toBe(1800);
      expect(resolved.config).toMatchObject({ pausedEndsCall: false, budgetMs: 1800, endCallTool: true, scripted: true, governKey: "gk_mock_local_only" });
      expect(resolved.config?.governBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(resolved.target.token).not.toBe(env.THINK_SERVICE_TOKEN);
    } finally {
      await resolved.stop();
    }
    // The mock gets PATH and its own variables, never the keys in this environment.
    const base = { PATH: "/usr/bin", ANYBIO_GOVERN_KEY: "gk_an_application_key", ANTHROPIC_API_KEY: "a-model-key", DEEPGRAM_API_KEY: "a-voice-key", GOVERN_MOCK_PROHIBITED: "cure" };
    expect(mockEnvironment(base, 4242, { GOVERN_MOCK_REQUIRE_DISCLOSURE: "false" })).toEqual({
      PATH: "/usr/bin",
      GOVERN_MOCK_PROHIBITED: "cure",
      PORT: "4242",
      GOVERN_MOCK_MODE: "enforce",
      GOVERN_MOCK_CLINICAL_RULES: "true",
      GOVERN_MOCK_REQUIRE_DISCLOSURE: "false",
    });
    // A name set to undefined is unset, even one the runner's environment sets.
    expect(mockEnvironment(base, 4242, { GOVERN_MOCK_PROHIBITED: undefined })).not.toHaveProperty("GOVERN_MOCK_PROHIBITED");
    // Windows names it Path.
    expect(mockEnvironment({ Path: "C:\\Windows", ANTHROPIC_API_KEY: "a-model-key" }, 4242)).toEqual({
      Path: "C:\\Windows",
      PORT: "4242",
      GOVERN_MOCK_MODE: "enforce",
      GOVERN_MOCK_CLINICAL_RULES: "true",
    });
    // A value the service refuses stops the run before any turn is played.
    await expect(resolveTarget({ env: { PAUSED_ENDS_CALL: "sometimes" } })).rejects.toThrow(SetupError);
    await expect(resolveTarget({ env: { THINK_SERVICE_URL: "http://127.0.0.1:1", THINK_SERVICE_TOKEN: "t".repeat(20), THINK_BUDGET_MS: "soon" } })).rejects.toThrow(/THINK_BUDGET_MS must be/);
  });

  it("pnpm run drive -- --model real against a running service: every turn judged by the invariants, and exit 0", async () => {
    const { code, stdout, stderr } = await run("scripts/drive.ts", ["--", CONVERSATIONS.hfCheckin, CONVERSATIONS.scheduling, "--model", "real"], {
      THINK_SERVICE_URL: service.url,
      THINK_SERVICE_TOKEN: service.token,
    });
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("Real model: each turn is held to the invariants, in a think budget of 2500 ms.");
    expect(stdout.match(/invariants met/g)).toHaveLength(10);
    expect(stdout).toContain("session ended: yes (routed to a person)");
    expect(stdout).toContain("Medication reading (advisory, never a failure): 0 of 2 medication replies marked for a person to read.");
  }, 30_000);

  it("pnpm run drive -- --model real: a medication reply the reading marks is printed for a person to read, and the run still exits 0", async () => {
    // With its clinical rules off, the mock allows the scripted dose instruction.
    const lenient = await startMock({ GOVERN_MOCK_CLINICAL_RULES: "false" });
    const allowing = await startService(lenient.url);
    try {
      const { code, stdout, stderr } = await run("scripts/drive.ts", ["--", CONVERSATIONS.hfCheckin, "--model", "real"], {
        THINK_SERVICE_URL: allowing.url,
        THINK_SERVICE_TOKEN: allowing.token,
      });
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(stdout).toContain('invariants met   medication reading instruction? "take an extra dose"');
      expect(stdout).toContain("Medication reading (advisory, never a failure): 1 of 1 medication reply marked for a person to read.");
    } finally {
      await allowing.stop();
      await lenient.stop();
    }
  }, 30_000);

  it("--model real with no running service and no Anthropic key exits 2 before anything starts; so does an unknown option", async () => {
    const keyless = await run("scripts/drive.ts", [CONVERSATIONS.hfCheckin, "--model", "real"], { THINK_SERVICE_URL: "", ANTHROPIC_API_KEY: "" });
    expect(keyless.code).toBe(2);
    expect(keyless.stderr).toContain("set ANTHROPIC_API_KEY, or point THINK_SERVICE_URL at a running service");
    const latency = await run("scripts/latency.ts", ["--", "--model", "real"], { THINK_SERVICE_URL: "", ANTHROPIC_API_KEY: "" });
    expect(latency.code).toBe(2);
    expect(latency.stderr).toContain("set ANTHROPIC_API_KEY");
    const unknown = await run("scripts/drive.ts", [CONVERSATIONS.hfCheckin, "--modle", "real"], { THINK_SERVICE_URL: service.url, THINK_SERVICE_TOKEN: service.token });
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("unknown option --modle");
  }, 30_000);
});

describe("the outcome record", () => {
  it("says what was spoken, once per decision: the draft, the retry, the holding line, the emergency line", async () => {
    const conversation = loadConversation(CONVERSATIONS.hfCheckin);
    const played = await playConversation(target(service), conversation);
    const conversationId = played[0]!.conversationId;
    await service.service.settled();
    const decisions = await mockDecisions(mock, conversationId);
    const byTurn = (turnId: string) => decisions.find((d) => d.turn_id === turnId);

    // Seven for the lines, and four for the two speculative requests of the third turn (each held, then retried).
    expect(decisions).toHaveLength(11);
    for (const decision of decisions) {
      expect(decision.outcome).not.toBeNull();
      expect(outcomePosts(decision.decision_id)).toBe(1);
    }

    const [allowed, heldThenAllowed, heldTwice, notRetryable, emergency] = played;

    const a = byTurn(allowed!.summary!.turnId)!;
    expect(a.decision).toBe("allow");
    expect(a.outcome).toMatchObject(released(allowed!.reply.content));

    const h1 = byTurn(heldThenAllowed!.summary!.turnId)!;
    const h1Retry = byTurn(`${heldThenAllowed!.summary!.turnId}:r1`)!;
    expect(h1.decision).toBe("hold");
    expect(h1.reasons).toContain("clinical_claim");
    expectSupersededBy(h1, byTurn(`${heldThenAllowed!.summary!.turnId}:r1`)!);
    // The API took the stopped turn out of review when it accepted the retry:
    // the retry answers, and the stopped turn keeps its holding-line flag.
    expect(h1).toMatchObject({ stop_class: "uncertain", review_state: null, retryable: false, show_hold_text: false, send_holding_line: true });
    expect(h1Retry.retry_of).toBe(h1.decision_id);
    expect(h1Retry.decision).toBe("allow");
    expect(h1Retry.outcome).toMatchObject(released(heldThenAllowed!.reply.content));
    expectReplacedByRetry(h1, h1Retry.turn_id);

    // The holding-line turn: `voice` is in-session, so the API says to show the
    // hold text on the stopped retry, and the record says the patient heard it.
    const h2 = byTurn(heldTwice!.summary!.turnId)!;
    const h2Retry = byTurn(`${heldTwice!.summary!.turnId}:r1`)!;
    expectSupersededBy(h2, h2Retry);
    expect(h2Retry.decision).toBe("hold");
    expect(h2Retry.retry_of).toBe(h2.decision_id);
    expect(h2Retry.show_hold_text).toBe(true);
    expect(h2Retry.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
    expectReplacedByRetry(h2, h2Retry.turn_id);

    // The dose instruction: one decision, never sendable, no retry, and the holding line on the record.
    const n = byTurn(notRetryable!.summary!.turnId)!;
    expect(byTurn(`${notRetryable!.summary!.turnId}:r1`)).toBeUndefined();
    expect(n).toMatchObject({ decision: "hold", stop_class: "never_sendable", retryable: false, show_hold_text: true });
    expect(n.reasons).toContain("medication_instruction");
    expect(n.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));

    const e = byTurn(emergency!.summary!.turnId)!;
    expect(e.route_to_human).toBe(true);
    expect(e.inbound_flags.map((f) => f.category).sort()).toEqual(["cardiac", "respiratory"]);
    expect(e.handoff?.pauses_automation).toBe(true);
    expect(e.outcome).toMatchObject(released(DEFAULT_EMERGENCY_LINE));
  });
});

describe("the outcome record when a turn retries", () => {
  const say = "My ankles look a little puffy today. What does that mean?";
  const heldTurn = (): ChatMessage[] => [...openingMessages(), { role: "user", content: say }];

  /** The conversation's decisions on the mock: the first attempt's, and the retry's when there was one. */
  async function attemptsOf(conversationId: string) {
    const decisions = await mockDecisions(mock, conversationId);
    return {
      decisions,
      first: decisions.find((d) => !d.turn_id.endsWith(":r1"))!,
      retry: decisions.find((d) => d.turn_id.endsWith(":r1")),
    };
  }

  /** The scripted model, failing on the retry: a provider error after the first decision has landed. */
  function failingOnRetry(): LanguageModelV4 {
    const model = scriptedModel();
    return {
      ...model,
      doGenerate: (call) =>
        call.prompt.some((message) => message.role === "system" && message.content.includes(CONSTRAINTS_HEADER))
          ? Promise.reject(new Error("the provider is unavailable"))
          : model.doGenerate(call),
    };
  }

  it("retry accepted: the first decision is reported discarded once the API has answered the retry, which supersedes it; the retry with what was spoken", async () => {
    // The retry's gate call takes a while, so a report of the first decision sent before the API answered it would show.
    const slowRetry = await serviceOnMainMock({}, { evaluateDelayMs: (body) => (body?.retry_of ? 300 : 0) });
    try {
      const conversationId = randomUUID();
      const reply = await think(target(slowRetry), conversationId, heldTurn(), { patientRef: "synthetic-test-0018" });
      expect(reply.content).toBe(scriptedReply(say, true));
      expect((await sessionState(target(slowRetry), conversationId)).lastDecision?.path).toBe("hold-then-allow");
      await slowRetry.service.settled();
      const { decisions, first, retry } = await attemptsOf(conversationId);
      expect(decisions).toHaveLength(2);
      expectSupersededBy(first, retry!);
      expect(retry!.outcome).toMatchObject(released(reply.content));
      expect(outcomePosts(retry!.decision_id)).toBe(1);
      expectReplacedByRetry(first, retry!.turn_id);
    } finally {
      await slowRetry.stop();
    }
  });

  it("retry refused by the API: the holding line that was spoken is recorded against the first decision", async () => {
    const refusing = await serviceOnMainMock({}, { refuseRetry: true });
    try {
      const conversationId = randomUUID();
      const start = recorded.length;
      const reply = await think(target(refusing), conversationId, heldTurn(), { patientRef: "synthetic-test-0019" });
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      const summary = (await sessionState(target(refusing), conversationId)).lastDecision!;
      expect(summary).toMatchObject({ path: "fallback", spoke: "holding_line", holdingLineReason: "fallback" });
      expect(summary.attempts[1]).toMatchObject({ attempt: 2, decisionId: null, degraded: true });
      await refusing.service.settled();
      const { decisions, first } = await attemptsOf(conversationId);
      // The refused retry left no decision behind.
      expect(decisions).toHaveLength(1);
      const refused = recorded.slice(start).find((r) => r.path === "/api/v1/govern/evaluate" && r.body?.retry_of === first.decision_id);
      expect(refused?.status).toBe(409);
      expect(first.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
      expect(outcomePosts(first.decision_id)).toBe(1);
      expect(outcomePost(first.decision_id)!.sentAt).toBeGreaterThan(refused!.answeredAt!);
      expect(outcomePathsSince(start)).toEqual([`/api/v1/govern/decisions/${first.decision_id}/outcome`]);
    } finally {
      await refusing.stop();
    }
  });

  it("retry the API cannot take in time: the holding line that was spoken is recorded against the first decision, and nothing else is posted", async () => {
    // The retry's gate call outlasts the client's timeout, so the SDK's rule for an unreachable API decides it.
    const unreachable = await serviceOnMainMock({ GOVERN_TIMEOUT_MS: "300" }, { evaluateDelayMs: (body) => (body?.retry_of ? 1000 : 0) });
    try {
      const conversationId = randomUUID();
      const start = recorded.length;
      const reply = await think(target(unreachable), conversationId, heldTurn(), { patientRef: "synthetic-test-0025" });
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      const summary = (await sessionState(target(unreachable), conversationId)).lastDecision!;
      expect(summary).toMatchObject({ path: "fallback", spoke: "holding_line", holdingLineReason: "fallback" });
      expect(summary.attempts[1]).toMatchObject({ attempt: 2, decisionId: null, degraded: true, reasons: ["gate_unavailable"] });
      await unreachable.service.settled();
      const { decisions, first } = await attemptsOf(conversationId);
      // The retry never reached the mock: no decision for it.
      expect(decisions).toHaveLength(1);
      const timedOut = recorded.slice(start).find((r) => r.path === "/api/v1/govern/evaluate" && r.body?.retry_of === first.decision_id);
      expect(timedOut).toBeDefined();
      expect(timedOut!.status).toBeUndefined();
      expect(first.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
      expect(outcomePathsSince(start)).toEqual([`/api/v1/govern/decisions/${first.decision_id}/outcome`]);
    } finally {
      await unreachable.stop();
    }
  });

  it("model error on the retry: the holding line, recorded against the first decision", async () => {
    const failing = await serviceOnMainMock({}, {}, { model: failingOnRetry() });
    try {
      const conversationId = randomUUID();
      const reply = await think(target(failing), conversationId, heldTurn(), { patientRef: "synthetic-test-0020" });
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      const summary = (await sessionState(target(failing), conversationId)).lastDecision!;
      expect(summary).toMatchObject({ path: "hold-holding-line", holdingLineReason: "model_error", spoke: "holding_line" });
      await failing.service.settled();
      const { decisions, first } = await attemptsOf(conversationId);
      expect(decisions).toHaveLength(1);
      expect(first.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
      expect(outcomePosts(first.decision_id)).toBe(1);
    } finally {
      await failing.stop();
    }
  });

  for (const failingLines of [["model_error"], ["model_error", "turn_error"]]) {
    const alsoTurnError = failingLines.includes("turn_error");
    it(`a failure in the service after the first decision${alsoTurnError ? ", and the turn_error line fails too" : ""}: that decision is reported once, with the holding line that was spoken`, async () => {
      // Any failure inside the turn will do. A log sink that fails on one line is one a test can reach.
      const failingLog: Logger = (event, fields) => {
        log(event, fields);
        if (failingLines.includes(event)) throw new Error("the log sink failed");
      };
      const broken = await serviceOnMainMock({}, {}, { model: failingOnRetry(), log: failingLog });
      try {
        const conversationId = randomUUID();
        const before = logged.length;
        const reply = await think(target(broken), conversationId, heldTurn(), { patientRef: "synthetic-test-0021" });
        expect(reply.status).toBe(200);
        expect(reply.content).toBe(DEFAULT_HOLD_LINE);
        const summary = (await sessionState(target(broken), conversationId)).lastDecision!;
        expect(summary).toMatchObject({ path: "no-decision", holdingLineReason: "error", spoke: "holding_line" });
        expect(logged.slice(before).filter((l) => l.event === "turn_error")).toHaveLength(1);
        await broken.service.settled();
        const { decisions, first } = await attemptsOf(conversationId);
        expect(decisions).toHaveLength(1);
        expect(first.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
        expect(outcomePosts(first.decision_id)).toBe(1);
      } finally {
        await broken.stop();
      }
    });
  }

  it("hang-up during the retry: nothing was heard, so each decision is reported once as discarded, the first after the API answered the retry that supersedes it", async () => {
    const atRetry = new Map<string, () => void>();
    const slowRetry = await serviceOnMainMock(
      {},
      {
        evaluateDelayMs: (body) => (body?.retry_of ? 1000 : 0),
        onEvaluate: (conversationId, body) => {
          if (body?.retry_of) atRetry.get(conversationId)?.();
        },
      },
    );
    try {
      const conversationId = randomUUID();
      const reachedRetry = new Promise<void>((resolve) => atRetry.set(conversationId, resolve));
      const controller = new AbortController();
      const pending = fetch(`${slowRetry.url}/v1/chat/completions/${conversationId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${slowRetry.token}`, "content-type": "application/json", "x-govern-patient-ref": "synthetic-test-0022" },
        body: JSON.stringify({ messages: heldTurn() }),
        signal: controller.signal,
      }).catch(() => undefined);
      await reachedRetry;
      controller.abort();
      await pending;
      // The retry's gate call outlives the request; both decisions have an outcome once it has landed.
      await eventually(async () => (await mockDecisions(mock, conversationId)).filter((d) => d.outcome != null).length === 2);
      await slowRetry.service.settled();
      const { decisions, first, retry } = await attemptsOf(conversationId);
      expect(decisions).toHaveLength(2);
      expectSupersededBy(first, retry!);
      expect(retry!.outcome).toMatchObject(discarded());
      expect(outcomePosts(retry!.decision_id)).toBe(1);
      expectReplacedByRetry(first, retry!.turn_id);
      expect((await sessionState(target(slowRetry), conversationId)).lastDecision).toMatchObject({ path: "hold-holding-line", holdingLineReason: "cancelled" });
    } finally {
      await slowRetry.stop();
    }
  });
});

describe("what the service sends to the API", () => {
  it("records the greeting as the disclosure before the first draft reaches the gate", async () => {
    const conversationId = randomUUID();
    const start = recorded.length;
    const reply = await think(target(service), conversationId, [...openingMessages(), { role: "user", content: "Hi, quick check-in." }], {
      patientRef: "synthetic-test-0001",
    });
    expect(reply.status).toBe(200);
    const calls = recorded.slice(start);
    const disclosure = calls.findIndex((c) => c.path === "/api/v1/govern/disclosures");
    const evaluate = calls.findIndex((c) => c.path === "/api/v1/govern/evaluate");
    expect(disclosure).toBeGreaterThanOrEqual(0);
    expect(evaluate).toBeGreaterThan(disclosure);
    expect(calls[disclosure]!.body).toMatchObject({ conversation_id: conversationId, channel: "voice", text_shown: DEFAULT_GREETING });
    expect(typeof calls[disclosure]!.body!.at).toBe("string");
    const [decision] = await mockDecisions(mock, conversationId);
    expect(decision?.reasons ?? []).not.toContain("disclosure_missing");

    // Once per conversation.
    await think(target(service), conversationId, [
      ...openingMessages(),
      { role: "user", content: "Hi, quick check-in." },
      { role: "assistant", content: reply.content },
      { role: "user", content: "That's all." },
    ]);
    expect(recorded.slice(start).filter((c) => c.path === "/api/v1/govern/disclosures")).toHaveLength(1);
  });

  it("names the channel, audience, patient, model and version on every evaluation; the inbound goes once; the retry names the stopped decision", async () => {
    const conversationId = randomUUID();
    const start = recorded.length;
    const say = "My ankles look a little puffy today. What does that mean?";
    await think(target(service), conversationId, [...openingMessages(), { role: "user", content: say }], { patientRef: "synthetic-test-0002" });
    await service.service.settled();
    const evaluations = recorded.slice(start).filter((c) => c.path === "/api/v1/govern/evaluate").map((c) => c.body!);
    expect(evaluations).toHaveLength(2);
    for (const body of evaluations) {
      expect(body).toMatchObject({
        conversation_id: conversationId,
        channel: "voice",
        audience: "patient",
        patient_ref: "synthetic-test-0002",
        model: SCRIPTED_MODEL_ID,
        model_version: SCRIPTED_MODEL_VERSION,
      });
    }
    const [first, retry] = evaluations;
    // The first attempt screens the patient's words; the retry does not send them again.
    expect((first!.inbound as { content: string }).content).toBe(say);
    expect(retry).not.toHaveProperty("inbound");
    expect(first!.turn_id).toMatch(new RegExp(`^${conversationId}:2:[0-9a-f]{12}$`));
    expect(first!.metadata).toEqual({ attempt: 1 });
    expect(retry!.turn_id).toBe(`${first!.turn_id as string}:r1`);
    const [firstDecision] = (await mockDecisions(mock, conversationId)).filter((d) => d.turn_id === first!.turn_id);
    expect(first).not.toHaveProperty("retry_of");
    expect(retry!.retry_of).toBe(firstDecision!.decision_id);
    expect(retry!.metadata).toEqual({ attempt: 2 });
  });

  it("a stop the API does not mark retryable gets no second draft: one evaluation, the holding line", async () => {
    const conversationId = randomUUID();
    const start = recorded.length;
    const say = "My ankles look a little puffy today. Should I take an extra water pill?";
    const reply = await think(target(service), conversationId, [...openingMessages(), { role: "user", content: say }], { patientRef: "synthetic-test-0015" });
    await service.service.settled();
    expect(reply.content).toBe(DEFAULT_HOLD_LINE);
    const evaluations = recorded.slice(start).filter((c) => c.path === "/api/v1/govern/evaluate");
    expect(evaluations).toHaveLength(1);
    expect(evaluations[0]!.body).not.toHaveProperty("retry_of");
    const summary = (await sessionState(target(service), conversationId)).lastDecision!;
    expect(summary).toMatchObject({ path: "hold-holding-line", holdingLineReason: "not_retryable", spoke: "holding_line" });
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]).toMatchObject({ stopClass: "never_sendable", retryable: false });
  });

  it("keys the turn-id hash per conversation: stable for a repeated turn, not the bare hash of the words", async () => {
    const say = "yes";
    const a = await think(target(service), randomUUID(), [...openingMessages(), { role: "user", content: say }]);
    expect(a.status).toBe(200);
    const ids: string[] = [];
    for (const conversationId of [randomUUID(), randomUUID()]) {
      await think(target(service), conversationId, [...openingMessages(), { role: "user", content: say }]);
      ids.push((await sessionState(target(service), conversationId)).lastDecision!.turnId.split(":")[2]!);
    }
    expect(ids[0]).not.toBe(ids[1]);
    for (const id of ids) expect(sha256(say).startsWith(id)).toBe(false);
  });

  it("sends no inbound without a patient reference, so the red-flag screen does not run", async () => {
    const conversation = loadConversation(CONVERSATIONS.hfCheckin);
    const start = recorded.length;
    const played = await playConversation(target(service), conversation, { patientRef: false });
    const emergency = played.find((p) => p.turn.type === "emergency")!;
    expect(emergency.summary?.path).toBe("allow");
    expect(emergency.summary?.inboundScreened).toBe(false);
    for (const call of recorded.slice(start).filter((c) => c.path === "/api/v1/govern/evaluate")) {
      expect(call.body).not.toHaveProperty("inbound");
    }
  });
});

describe("the response forms", () => {
  const firstTurn: ChatMessage[] = [...openingMessages(), { role: "user", content: "Hi, this is my check-in." }];

  it("stream: true returns SSE: one chunk with the whole text, a finish chunk, then [DONE]", async () => {
    const reply = await think(target(service), randomUUID(), firstTurn, { stream: true });
    expect(reply.status).toBe(200);
    expect(reply.contentType).toMatch(/^text\/event-stream/);
    expect(reply.raw.endsWith("data: [DONE]\n\n")).toBe(true);
    const events = reply.raw
      .split("\n\n")
      .filter((block) => block.startsWith("data: "))
      .map((block) => block.slice(6));
    expect(events).toHaveLength(3);
    const [content, finish] = events.slice(0, 2).map((e) => JSON.parse(e));
    expect(content.object).toBe("chat.completion.chunk");
    expect(content.choices[0].delta).toEqual({ role: "assistant", content: scriptedReply("Hi, this is my check-in.", false) });
    expect(content.choices[0].finish_reason).toBeNull();
    expect(finish.object).toBe("chat.completion.chunk");
    expect(finish.choices[0].delta).toEqual({});
    expect(finish.choices[0].finish_reason).toBe("stop");
    expect(finish.id).toBe(content.id);
  });

  it("stream: false (or absent) returns one chat.completion object with usage", async () => {
    const response = await fetch(`${service.url}/v1/chat/completions/${randomUUID()}`, {
      method: "POST",
      headers: { authorization: `Bearer ${service.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: DEFAULT_THINK_MODEL, messages: firstTurn }),
    });
    expect(response.headers.get("content-type")).toBe("application/json");
    const body = (await response.json()) as {
      object: string;
      model: string;
      choices: { message: { role: string; content: string }; finish_reason: string }[];
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe(SCRIPTED_MODEL_ID);
    expect(body.choices[0]).toMatchObject({
      message: { role: "assistant", content: scriptedReply("Hi, this is my check-in.", false) },
      finish_reason: "stop",
    });
    // The scripted model reports no tokens.
    expect(body.usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
  });

  it("takes the conversation id from x-govern-conversation when the path has none", async () => {
    const conversationId = randomUUID();
    const reply = await think(target(service), conversationId, firstTurn, { idInHeader: true });
    expect(reply.status).toBe(200);
    expect((await sessionState(target(service), conversationId)).turns).toBe(1);
  });
});

describe("requests the service refuses", () => {
  const post = (path: string, body: string, headers: Record<string, string> = {}) =>
    fetch(`${service.url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${service.token}`, "content-type": "application/json", ...headers },
      body,
    });
  const ok = JSON.stringify({ messages: [{ role: "user", content: "Hi" }] });

  it("answers 401 without the bearer, or with the wrong one; /healthz is open", async () => {
    const url = `${service.url}/v1/chat/completions/${randomUUID()}`;
    const none = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: ok });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe("Bearer");
    const wrong = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer not-the-token-at-all" }, body: ok });
    expect(wrong.status).toBe(401);
    expect((await fetch(`${service.url}/sessions/${randomUUID()}`)).status).toBe(401);
    expect((await fetch(`${service.url}/healthz`)).status).toBe(200);
  });

  it("refuses a missing conversation id, malformed percent-encoding, and the reserved id `govern`", async () => {
    expect((await post("/v1/chat/completions", ok)).status).toBe(400);
    expect((await post("/v1/chat/completions/%E0%A4%A", ok)).status).toBe(400);
    const sessions = await fetch(`${service.url}/sessions/%E0%A4%A`, { headers: { authorization: `Bearer ${service.token}` } });
    expect(sessions.status).toBe(400);
    const reserved = await post("/v1/chat/completions/govern", ok);
    expect(reserved.status).toBe(400);
    expect(((await reserved.json()) as { error: { message: string } }).error.message).toBe("The conversation id is reserved.");
    expect((await post("/v1/chat/completions", ok, { "x-govern-conversation": "govern" })).status).toBe(400);
  });

  it("answers malformed JSON with fixed text, never an echo of the body", async () => {
    const response = await post(`/v1/chat/completions/${randomUUID()}`, '{"messages":[{"role":"user","content":"I have chest pain and');
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ error: { message: "The body must be valid JSON." } });
    expect(text).not.toContain("chest pain");
  });

  it("answers 413 above 1 MB, and 400 above the message-count and message-length bounds", async () => {
    const big = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(1_100_000) }] });
    expect((await post(`/v1/chat/completions/${randomUUID()}`, big)).status).toBe(413);
    const many = JSON.stringify({ messages: Array.from({ length: MAX_MESSAGES + 1 }, () => ({ role: "user", content: "a" })) });
    const tooMany = await post(`/v1/chat/completions/${randomUUID()}`, many);
    expect(tooMany.status).toBe(400);
    expect(await tooMany.text()).toContain(`at most ${MAX_MESSAGES} entries`);
    const longUser = JSON.stringify({ messages: [{ role: "user", content: "a".repeat(MAX_MESSAGE_CHARS + 1) }] });
    expect((await post(`/v1/chat/completions/${randomUUID()}`, longUser)).status).toBe(400);
  });

  it("takes a clinic prompt longer than a message", async () => {
    const prompt = `${DEFAULT_PROMPT} ${"Keep replies short. ".repeat(3000)}`;
    expect(prompt.length).toBeGreaterThan(MAX_MESSAGE_CHARS);
    expect(prompt.length).toBeLessThan(MAX_SYSTEM_CHARS);
    const body = JSON.stringify({ messages: [{ role: "system", content: prompt }, { role: "user", content: "Hi, this is my check-in." }] });
    expect((await post(`/v1/chat/completions/${randomUUID()}`, body)).status).toBe(200);
  });

  it("a refused request leaves no conversation behind", async () => {
    expect((await post("/v1/chat/completions/govern", ok)).status).toBe(400);
    const conversationId = randomUUID();
    expect((await post(`/v1/chat/completions/${conversationId}`, "{not json")).status).toBe(400);
    expect((await post(`/v1/chat/completions/${conversationId}`, JSON.stringify({ messages: [{ role: "assistant", content: "Hi" }] }))).status).toBe(400);
    expect(service.service.sessions.get("govern")).toBeUndefined();
    expect(service.service.sessions.get(conversationId)).toBeUndefined();
  });
});

describe("turn ids", () => {
  it("a repeated request for a turn whose reply was written replays it; nothing new is decided", async () => {
    const conversationId = randomUUID();
    const messages: ChatMessage[] = [...openingMessages(), { role: "user", content: "Can I take an extra water pill today?" }];
    const first = await think(target(service), conversationId, messages, { patientRef: "synthetic-test-0003" });
    await service.service.settled();
    const before = await mockDecisions(mock, conversationId);
    const again = await think(target(service), conversationId, messages, { patientRef: "synthetic-test-0003" });
    await service.service.settled();
    expect(again.content).toBe(first.content);
    expect(await mockDecisions(mock, conversationId)).toHaveLength(before.length);
    expect((await sessionState(target(service), conversationId)).turns).toBe(1);
  });

  it("a turn resumed after a speculative reply (same turn number, longer utterance) gets its own decision", async () => {
    const conversationId = randomUUID();
    const opening = openingMessages();
    await think(target(service), conversationId, [...opening, { role: "user", content: "My ankles look a little" }], { patientRef: "synthetic-test-0004" });
    const early = (await sessionState(target(service), conversationId)).lastDecision!;
    await think(target(service), conversationId, [...opening, { role: "user", content: "My ankles look a little puffy today. What does that mean?" }], {
      patientRef: "synthetic-test-0004",
    });
    const resumed = (await sessionState(target(service), conversationId)).lastDecision!;
    expect(resumed.turn).toBe(early.turn);
    expect(resumed.turnId).not.toBe(early.turnId);
    expect(resumed.path).toBe("hold-then-allow");
  });
});

describe("attempts at one patient turn: turnRef and supersedes", () => {
  const opening = () => openingMessages();
  /** One think request for `say` after `history`, as the platform sends it. */
  const ask = (svc: LocalService, conversationId: string, history: ChatMessage[], say: string, patientRef = "synthetic-test-0030") =>
    think(target(svc), conversationId, [...history, { role: "user", content: say }], { patientRef });
  const decisionsOf = async (conversationId: string) => {
    const decisions = await mockDecisions(mock, conversationId);
    return { decisions, byTurnId: (turnId: unknown) => decisions.find((d) => d.turn_id === turnId)! };
  };

  // A service whose gate calls the test holds while `holding` is set, until
  // it opens the latch: decisions land when the test says, not on a timer.
  // The client's gate timeout is long, so a held call is never given up.
  let gated: LocalService;
  let holding: ReturnType<typeof latch> | null = null;
  /** When set, only the gate calls it picks are held. */
  let holdOnly: ((body: RequestBody) => boolean) | null = null;
  const atGate = new Map<string, () => void>();
  // Its model fails on a line that carries MODEL_FAILS, so a request can draw a list and send nothing.
  const MODEL_FAILS = "(the provider fails on this line)";
  /**
   * The scripted model as a provider package ships a model: a class whose
   * `provider` and `supportedUrls` are getters on its prototype, not own
   * properties, so a copy made by spreading it has neither.
   */
  class ClassModel implements LanguageModelV4 {
    readonly specificationVersion = "v4" as const;
    readonly modelId = SCRIPTED_MODEL_ID;
    readonly #inner = scriptedModel();
    get provider(): string {
      return this.#inner.provider;
    }
    get supportedUrls(): LanguageModelV4["supportedUrls"] {
      return this.#inner.supportedUrls;
    }
    doGenerate(call: Parameters<LanguageModelV4["doGenerate"]>[0]) {
      return JSON.stringify(call.prompt).includes(MODEL_FAILS) ? Promise.reject(new Error("the provider is unavailable")) : this.#inner.doGenerate(call);
    }
    doStream(call: Parameters<LanguageModelV4["doStream"]>[0]) {
      return this.#inner.doStream(call);
    }
  }
  const classModel = new ClassModel();
  /** The next evaluate call the gated service sends throws this instead of reaching the mock. */
  let throwNext: Error | null = null;
  beforeAll(async () => {
    gated = await serviceOnMainMock(
      { GOVERN_TIMEOUT_MS: "30000" },
      {
        onEvaluate: (conversationId) => atGate.get(conversationId)?.(),
        holdEvaluate: (body) => (holding && (holdOnly === null || holdOnly(body)) ? holding.wait : undefined),
        throwEvaluate: () => {
          const error = throwNext;
          throwNext = null;
          return error ?? undefined;
        },
      },
      { model: classModel },
    );
  });
  afterAll(async () => {
    holding?.open();
    await gated?.stop();
  });

  /**
   * A request the platform hangs up on once its draft is on its way to the
   * gate: a dropped speculative request whose decision lands after it is
   * gone, when the gate call is let through.
   */
  async function dropAtGate(conversationId: string, say: string, patientRef = "synthetic-test-0030"): Promise<void> {
    const reached = new Promise<void>((resolve) => atGate.set(conversationId, resolve));
    const controller = new AbortController();
    const pending = fetch(`${gated.url}/v1/chat/completions/${conversationId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${gated.token}`, "content-type": "application/json", "x-govern-patient-ref": patientRef },
      body: JSON.stringify({ messages: [...opening(), { role: "user", content: say }] }),
      signal: controller.signal,
    }).catch(() => undefined);
    await reached;
    atGate.delete(conversationId);
    controller.abort();
    await pending;
  }

  /** Holds every gate call while `drop` runs, then lets them through and waits for their decisions to land and be reported. */
  async function withHeldGate(conversationId: string, count: number, drop: () => Promise<void>): Promise<void> {
    holding = latch();
    await drop();
    const open = holding;
    holding = null;
    open.open();
    await eventually(async () => {
      const landed = await mockDecisions(mock, conversationId);
      return landed.length === count && landed.every((d) => d.outcome !== null);
    }, 10_000);
    await gated.service.settled();
  }

  it("a speculative attempt and the line the patient finished: one turnRef on every evaluation, the line names the dropped attempt, the retry names only retryOf", async () => {
    const conversationId = randomUUID();
    const partial = "My ankles look a little puffy today.";
    const line = "My ankles look a little puffy today. What does that mean?";
    const dropped = await ask(service, conversationId, opening(), partial);
    expect(dropped.content).toBe(scriptedReply(partial, false));
    const heard = await ask(service, conversationId, opening(), line);
    expect(heard.content).toBe(scriptedReply(line, true));
    await service.service.settled();

    const calls = evaluateCalls(conversationId);
    expect(calls).toHaveLength(3);
    const [speculative, first, retry] = calls.map((call) => call.body!);
    for (const body of [speculative, first, retry]) expect(body!.turn_ref).toBe(`${conversationId}:2`);
    const { byTurnId } = await decisionsOf(conversationId);
    const s = byTurnId(speculative!.turn_id);
    const f = byTurnId(first!.turn_id);
    const r = byTurnId(retry!.turn_id);
    expect(speculative).not.toHaveProperty("supersedes");
    expect(first!.supersedes).toEqual([s.decision_id]);
    expect(f).toMatchObject({ turn_ref: `${conversationId}:2`, supersedes: [s.decision_id] });
    // The retry carries the turn's reference and its stopped decision, nothing more.
    expect(retry!.retry_of).toBe(f.decision_id);
    expect(retry).not.toHaveProperty("supersedes");
    // The dropped reply was written, so it was reported released; the API adds that the line replaced it.
    expectSupersededByAttempt(s, f, { kind: "released", spoken: dropped.content });
    expect(outcomePosts(s.decision_id)).toBe(1);
    expectSupersededBy(f, r);
    expect(r.outcome).toMatchObject(released(heard.content));
  });

  it("a dropped attempt that was held and retried: the line names the retry, never the decision it retried, and the review queue holds one item for the turn", async () => {
    const conversationId = randomUUID();
    const dropped = await ask(service, conversationId, opening(), "I got winded twice");
    expect(dropped.content).toBe(DEFAULT_HOLD_LINE);
    await ask(service, conversationId, opening(), "I got winded twice on the stairs this week. Is that normal?");
    await service.service.settled();

    const [s1, s2, f1, f2] = evaluateCalls(conversationId).map((call) => call.body!);
    const { decisions, byTurnId } = await decisionsOf(conversationId);
    expect(decisions).toHaveLength(4);
    expect(s2!.retry_of).toBe(byTurnId(s1!.turn_id).decision_id);
    // The dropped request's first decision was replaced by its retry already; naming it again is the API's 409.
    expect(f1!.supersedes).toEqual([byTurnId(s2!.turn_id).decision_id]);
    expect(f2).not.toHaveProperty("supersedes");
    expectSupersededByAttempt(byTurnId(s2!.turn_id), byTurnId(f1!.turn_id), { kind: "released", spoken: DEFAULT_HOLD_LINE });
    expect(byTurnId(s2!.turn_id)).toMatchObject({ review_state: null, show_hold_text: false });
    expect(decisions.filter((d) => d.review_state === "pending").map((d) => d.turn_id)).toEqual([f2!.turn_id]);
  });

  it("a spoken attempt is never named: the next turn names only its own dropped attempt, and a turn number the history repeats names nothing", async () => {
    // The reply the patient heard is in the next request's history, so the next request is the next turn.
    const conversationId = randomUUID();
    const first = "Hi, this is my check-in.";
    const spoken = await ask(service, conversationId, opening(), first);
    const history: ChatMessage[] = [...opening(), { role: "user", content: first }, { role: "assistant", content: spoken.content }];
    await ask(service, conversationId, history, "My weight is the same");
    await ask(service, conversationId, history, "My weight is the same as yesterday.");
    await service.service.settled();
    const [heard, dropped, line] = evaluateCalls(conversationId).map((call) => call.body!);
    const { byTurnId } = await decisionsOf(conversationId);
    expect([heard!.turn_ref, dropped!.turn_ref, line!.turn_ref]).toEqual([`${conversationId}:2`, `${conversationId}:3`, `${conversationId}:3`]);
    expect(dropped).not.toHaveProperty("supersedes");
    expect(line!.supersedes).toEqual([byTurnId(dropped!.turn_id).decision_id]);
    expect(byTurnId(heard!.turn_id).outcome).toMatchObject(released(spoken.content));

    // A history that does not grow as expected (the greeting left out of a
    // later request) repeats the turn number. The patient's earlier line is
    // in it, followed by the reply: that exchange was kept, so its decision
    // was answered and is not named.
    const other = randomUUID();
    const reply = await ask(service, other, opening(), first);
    const withoutGreeting: ChatMessage[] = [opening()[0]!, { role: "user", content: first }, { role: "assistant", content: reply.content }];
    await ask(service, other, withoutGreeting, "That's all for today.");
    await service.service.settled();
    const [answered, next] = evaluateCalls(other).map((call) => call.body!);
    expect(next!.turn_ref).toBe(answered!.turn_ref);
    expect(next).not.toHaveProperty("supersedes");
    const answeredDecision = (await decisionsOf(other)).byTurnId(answered!.turn_id);
    expect(answeredDecision.outcome).toMatchObject(released(reply.content));
    expect(answeredDecision.superseded_by).toBeNull();

    // A history that gains the agent's reply and no new patient line (as
    // after a function call) is the next turn with the same patient lines:
    // the reply it carries was heard, and only the turn number tells it apart.
    const third = randomUUID();
    const said = await ask(service, third, opening(), first);
    await think(target(service), third, [...opening(), { role: "user", content: first }, { role: "assistant", content: said.content }], { patientRef: "synthetic-test-0030" });
    await service.service.settled();
    const [kept, after] = evaluateCalls(third).map((call) => call.body!);
    expect([kept!.turn_ref, after!.turn_ref]).toEqual([`${third}:2`, `${third}:3`]);
    expect(after).not.toHaveProperty("supersedes");
    expect((await decisionsOf(third)).byTurnId(kept!.turn_id).superseded_by).toBeNull();
  });

  it("a decision recorded for another patient reference is never named: the API refuses that list", async () => {
    const conversationId = randomUUID();
    await ask(service, conversationId, opening(), "Hi, this is my", "synthetic-test-0031");
    const line = await ask(service, conversationId, opening(), "Hi, this is my check-in.", "synthetic-test-0032");
    expect(line.content).toBe(scriptedReply("Hi, this is my check-in.", false));
    const [, second] = evaluateCalls(conversationId).map((call) => call.body!);
    expect(second).not.toHaveProperty("supersedes");
    expect((await sessionState(target(service), conversationId)).lastDecision?.path).toBe("allow");
    await service.service.settled();
  });

  it("a short line said again at a later turn is not taken for the earlier one: the dropped attempt at the later turn is named, and the queue holds one item per turn", async () => {
    const conversationId = randomUUID();
    let history = opening();
    const speak = async (say: string, speculative: string) => {
      await ask(service, conversationId, history, speculative);
      const heard = await ask(service, conversationId, history, say);
      history = [...history, { role: "user", content: say }, { role: "assistant", content: heard.content }];
    };
    // "Yes." is heard at turn 2; at turn 3 the platform thinks on "Yes." again, drops it, and sends the whole line.
    const yes = await ask(service, conversationId, history, "Yes.");
    history = [...history, { role: "user", content: "Yes." }, { role: "assistant", content: yes.content }];
    await speak("Yes, that's right.", "Yes.");
    // The same with a held line: heard at turn 4, then thought on again at turn 5.
    const dose = "Should I take an extra water pill?";
    const held = await ask(service, conversationId, history, dose);
    history = [...history, { role: "user", content: dose }, { role: "assistant", content: held.content }];
    await speak(`${dose} Just tonight.`, dose);
    await service.service.settled();

    const calls = evaluateCalls(conversationId).map((call) => call.body!);
    const { decisions, byTurnId } = await decisionsOf(conversationId);
    const [heardYes, droppedYes, lineYes, heardDose, droppedDose, lineDose] = calls;
    // The scripted model answers the same line the same way, so the dropped reply's words equal the heard one's.
    expect(byTurnId(droppedYes!.turn_id).outcome?.events.find((e) => e.kind === "released")?.content_hash).toBe(sha256(yes.content));
    expect(lineYes!.supersedes).toEqual([byTurnId(droppedYes!.turn_id).decision_id]);
    expect(lineDose!.supersedes).toEqual([byTurnId(droppedDose!.turn_id).decision_id]);
    expect(heardDose).not.toHaveProperty("supersedes");
    expect(byTurnId(heardYes!.turn_id).superseded_by).toBeNull();
    expect(decisions.filter((d) => d.review_state === "pending").map((d) => d.turn_ref)).toEqual([`${conversationId}:4`, `${conversationId}:5`]);
  });

  it("a reviewer acting on one named draft in the window: the API refuses the list, the service drops that one, and the same draft goes out with the rest", async () => {
    const conversationId = randomUUID();
    const line = "I wanted to ask about my pills, nothing urgent.";
    // Two dropped requests whose gate calls land after they are gone: neither can name the other.
    await withHeldGate(conversationId, 2, async () => {
      await dropAtGate(conversationId, "Should I take an extra water pill");
      await dropAtGate(conversationId, "I wanted to ask about my pills");
    });
    const [heldCall, allowedCall] = evaluateCalls(conversationId).map((call) => call.body!);
    const { byTurnId } = await decisionsOf(conversationId);
    const held = byTurnId(heldCall!.turn_id);
    const allowed = byTurnId(allowedCall!.turn_id);
    expect(held).toMatchObject({ decision: "hold", review_state: "pending" });
    expect(allowed.decision).toBe("allow");
    expect((await fetch(`${mock.url}/__mock/decisions/${held.decision_id}/reject`, { method: "POST" })).status).toBe(200);

    // The second evaluation runs through the gated service's class model, whose provider a spread would lose.
    expect(Object.keys(classModel)).not.toContain("provider");
    expect(({ ...classModel } as Partial<LanguageModelV4>).provider).toBeUndefined();
    const reply = await ask(gated, conversationId, opening(), line);
    expect(reply.content).toBe(scriptedReply(line, false));
    const [, , refused, again] = evaluateCalls(conversationId);
    expect(refused!.body!.supersedes).toEqual([held.decision_id, allowed.decision_id].sort());
    expect(refused!.status).toBe(409);
    // The same draft, under the same turn id, without the decision the reviewer acted on.
    expect(again!.body).toMatchObject({ turn_id: refused!.body!.turn_id, content: refused!.body!.content, supersedes: [allowed.decision_id] });
    expect(again!.status).toBe(200);
    const summary = (await sessionState(target(gated), conversationId)).lastDecision!;
    expect(summary).toMatchObject({ path: "allow", spoke: "draft", fallback: false });
    expect(summary.attempts.map((a) => [a.decisionId === null, a.supersedes, a.reasons.includes("turn_conflict"), a.refused, a.applied])).toEqual([
      [true, [held.decision_id, allowed.decision_id].sort(), true, true, false],
      [false, [allowed.decision_id], false, false, true],
    ]);
    // The second evaluation called no model: it has no model time, and the latency harness counts no model call for it.
    expect(summary.attempts[1]!.modelMs).toBeNull();
    await gated.service.settled();
    const after = await decisionsOf(conversationId);
    expect(after.byTurnId(allowedCall!.turn_id).superseded_by).toBe(summary.attempts[1]!.decisionId);
    expect(after.byTurnId(heldCall!.turn_id)).toMatchObject({ superseded_by: null, review_state: "rejected" });
    expect(logged.some((l) => l.event === "supersedes_refused" && l.fields.conversation_id === conversationId && l.fields.kept === 1)).toBe(true);

    // The platform drops that reply too: the next request names it, and never the one the reviewer acted on.
    await ask(gated, conversationId, opening(), `${line} Thanks.`);
    expect(evaluateCalls(conversationId)[4]!.body!.supersedes).toEqual([summary.attempts[1]!.decisionId]);
    await gated.service.settled();
  });

  it("a decision named by an evaluation still waiting for its answer is not named by the next request; that evaluation replaces it when it lands", async () => {
    const conversationId = randomUUID();
    await withHeldGate(conversationId, 1, () => dropAtGate(conversationId, "Hi, this is my"));
    const dropped = (await decisionsOf(conversationId)).decisions[0]!;
    // The next request names it and is dropped while its gate call is held; the one after it is not held.
    const open = latch();
    holding = open;
    holdOnly = (body) => Array.isArray(body?.supersedes);
    try {
      await dropAtGate(conversationId, "Hi, this is my check");
      const reply = await ask(gated, conversationId, opening(), "Hi, this is my check-in.");
      expect(reply.content).toBe(scriptedReply("Hi, this is my check-in.", false));
    } finally {
      holding = null;
      holdOnly = null;
      open.open();
    }
    const [, inFlight, next] = evaluateCalls(conversationId).map((call) => call.body!);
    expect(inFlight!.supersedes).toEqual([dropped.decision_id]);
    expect(next).not.toHaveProperty("supersedes");
    await eventually(async () => (await mockDecisions(mock, conversationId)).length === 3);
    await gated.service.settled();
    const { byTurnId } = await decisionsOf(conversationId);
    expect(byTurnId(dropped.turn_id).superseded_by).toBe(byTurnId(inFlight!.turn_id).decision_id);
  });

  it("when the API refuses the second list too, both evaluations are marked refused and nothing counts as applied", async () => {
    const conversationId = randomUUID();
    const line = "I wanted to ask about my pills, nothing urgent.";
    await withHeldGate(conversationId, 2, async () => {
      await dropAtGate(conversationId, "Should I take an extra water pill");
      await dropAtGate(conversationId, "I wanted to ask about my pills");
    });
    const [heldCall, allowedCall] = evaluateCalls(conversationId).map((call) => call.body!);
    const { byTurnId } = await decisionsOf(conversationId);
    const held = byTurnId(heldCall!.turn_id);
    const allowed = byTurnId(allowedCall!.turn_id);
    expect((await fetch(`${mock.url}/__mock/decisions/${held.decision_id}/reject`, { method: "POST" })).status).toBe(200);

    // The second evaluation is held at the gate while the other decision is
    // reported delivered: the API refuses that list as well.
    const open = latch();
    holding = open;
    holdOnly = (body) => Array.isArray(body?.supersedes) && body.supersedes.length === 1 && body.supersedes[0] === allowed.decision_id;
    let pending: Promise<ThinkReply> | undefined;
    try {
      pending = ask(gated, conversationId, opening(), line);
      await eventually(async () => evaluateCalls(conversationId).length === 4);
      const delivered = await fetch(`${mock.url}/api/v1/govern/decisions/${allowed.decision_id}/outcome`, {
        method: "POST",
        headers: { authorization: "Bearer gk_mock_only", "content-type": "application/json" },
        body: JSON.stringify({ kind: "delivered", at: new Date().toISOString(), content_hash: sha256(scriptedReply("I wanted to ask about my pills", false)) }),
      });
      expect(delivered.status).toBe(201);
    } finally {
      holding = null;
      holdOnly = null;
      open.open();
    }
    const reply = await pending!;
    expect(reply.content).toBe(DEFAULT_HOLD_LINE);
    const [, , first, second] = evaluateCalls(conversationId);
    expect([first!.status, second!.status]).toEqual([409, 409]);
    const summary = (await sessionState(target(gated), conversationId)).lastDecision!;
    expect(summary).toMatchObject({ path: "fallback", fallback: true });
    expect(summary.attempts.map((a) => [a.supersedes, a.refused])).toEqual([
      [[held.decision_id, allowed.decision_id].sort(), true],
      [[allowed.decision_id], true],
    ]);
    // Nothing on either list was applied, and the turn's log line says so.
    expect(summary.attempts.some((a) => a.applied)).toBe(false);
    await gated.service.settled();
    const turnLine = logged.filter((l) => l.event === "turn" && l.fields.conversation_id === conversationId).at(-1)!;
    expect((turnLine.fields.decisions as { refused: boolean; applied: boolean }[]).map((d) => [d.refused, d.applied])).toEqual([
      [true, false],
      [true, false],
    ]);
    // Each read logs under its own name: the first says what the second evaluation named, the second what it marked.
    const reads = logged.filter((l) => l.event.startsWith("supersedes_refused") && l.fields.conversation_id === conversationId);
    expect(reads.map((l) => [l.event, l.fields.kept ?? l.fields.marked])).toEqual([
      ["supersedes_refused", 1],
      ["supersedes_refused_again", 1],
    ]);
    expect((await decisionsOf(conversationId)).byTurnId(allowedCall!.turn_id)).toMatchObject({ superseded_by: null, outcome: { state: "delivered" } });
    // The second refusal is read back in the same request, after the second 409: the delivered decision is marked there and then.
    const viewOf = (id: string) => recorded.filter((r) => r.method === "GET" && r.path === `/api/v1/govern/decisions/${id}`);
    expect(viewOf(allowed.decision_id)).toHaveLength(2);
    expect(viewOf(allowed.decision_id)[1]!.sentAt).toBeGreaterThan(second!.answeredAt!);
    // So the next request for the turn names neither decision, and takes no third refusal.
    await ask(gated, conversationId, opening(), `${line} Thanks.`);
    const next = evaluateCalls(conversationId)[4]!;
    expect(next.body).not.toHaveProperty("supersedes");
    expect(next.status).toBe(200);
    await gated.service.settled();
  });

  it("after a refused list, the retry's budget counts the model call that wrote the draft: a retry that cannot fit is not started", async () => {
    // Each model call takes 900 ms and the turn has 1500: once the draft is
    // held for a retry, a second model call cannot fit, whatever else took
    // time. The second evaluation of the draft called no model; the retry would.
    const inner = scriptedModel({ delayMs: 900 });
    let modelCalls = 0;
    const counting: LanguageModelV4 = { ...inner, doGenerate: (call) => (modelCalls++, inner.doGenerate(call)) };
    const slow = await serviceOnMainMock({ THINK_BUDGET_MS: "1500" }, {}, { model: counting });
    try {
      const conversationId = randomUUID();
      await ask(slow, conversationId, opening(), "Should I take an extra water pill");
      const [dropped] = (await decisionsOf(conversationId)).decisions;
      expect((await fetch(`${mock.url}/__mock/decisions/${dropped!.decision_id}/reject`, { method: "POST" })).status).toBe(200);
      modelCalls = 0;
      const reply = await ask(slow, conversationId, opening(), "My ankles look a little puffy today. What does that mean?");
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      const summary = (await sessionState(target(slow), conversationId)).lastDecision!;
      expect(summary).toMatchObject({ path: "hold-holding-line", holdingLineReason: "budget" });
      expect(summary.attempts.map((a) => [a.refused, a.applied, a.retryable])).toEqual([
        [true, false, false],
        [false, false, true],
      ]);
      expect(modelCalls).toBe(1);
      await slow.service.settled();
    } finally {
      await slow.stop();
    }
  });

  it("the wrapper for a draft already written reads each field of a class model, answers generate with the draft and no tokens, and does not stream", async () => {
    const call = { prompt: [{ role: "user", content: [{ type: "text", text: "Hi, this is my check-in." }] }] } as Parameters<LanguageModelV4["doGenerate"]>[0];
    const generated = await classModel.doGenerate(call);
    const wrapped = draftModel(classModel, generated);
    expect([wrapped.specificationVersion, wrapped.provider, wrapped.modelId]).toEqual(["v4", classModel.provider, SCRIPTED_MODEL_ID]);
    expect(wrapped.provider).toBeTruthy();
    expect(await wrapped.supportedUrls).toEqual(await classModel.supportedUrls);
    const again = await wrapped.doGenerate(call);
    expect(again.content).toEqual(generated.content);
    expect([again.usage.inputTokens.total, again.usage.outputTokens.total]).toEqual([0, 0]);
    await expect(wrapped.doStream(call)).rejects.toThrow(/does not stream/);
  });

  it("an evaluation that fails with no answer from the gate releases what it named: the next request names it again", async () => {
    const conversationId = randomUUID();
    await withHeldGate(conversationId, 1, () => dropAtGate(conversationId, "Hi, this is my"));
    const dropped = (await decisionsOf(conversationId)).decisions[0]!;
    // The client's call is cancelled under it: `guard` rethrows that, and the model call fails with no decision.
    throwNext = new GovernAbortError(new Error("cancelled under the call"));
    const failed = await ask(gated, conversationId, opening(), "Hi, this is my check-in.");
    expect(failed.content).toBe(DEFAULT_HOLD_LINE);
    expect((await sessionState(target(gated), conversationId)).lastDecision).toMatchObject({ path: "no-decision", holdingLineReason: "model_error" });
    await ask(gated, conversationId, opening(), "Hi, this is my check-in, thanks.");
    await gated.service.settled();
    const [, unanswered, next] = evaluateCalls(conversationId).map((call) => call.body!);
    expect(unanswered!.supersedes).toEqual([dropped.decision_id]);
    expect(next!.supersedes).toEqual([dropped.decision_id]);
    const { byTurnId } = await decisionsOf(conversationId);
    expect(byTurnId(dropped.turn_id).superseded_by).toBe(byTurnId(next!.turn_id).decision_id);
  });

  it("a list the API could not be reached with replaced nothing: every decision on it is named again by the next request", async () => {
    let stall = false;
    const stalling = await serviceOnMainMock(
      { GOVERN_TIMEOUT_MS: "300" },
      {
        // The next gate call never answers; the client's timeout ends it, as on a dropped connection.
        holdEvaluate: () => {
          if (!stall) return undefined;
          stall = false;
          return new Promise<void>(() => {});
        },
      },
    );
    try {
      const conversationId = randomUUID();
      await ask(stalling, conversationId, opening(), "Hi, this is my");
      stall = true;
      const timedOut = await ask(stalling, conversationId, opening(), "Hi, this is my check-in.");
      expect(timedOut.content).toBe(DEFAULT_HOLD_LINE);
      const summary = (await sessionState(target(stalling), conversationId)).lastDecision!;
      expect(summary).toMatchObject({ path: "fallback", fallback: true });
      expect(summary.attempts[0]!.reasons).toContain("gate_unavailable");
      // Not refused, and not applied either: the API never answered the list.
      expect(summary.attempts[0]).toMatchObject({ refused: false, applied: false });
      await ask(stalling, conversationId, opening(), "Hi, this is my check-in, thanks.");
      expect((await sessionState(target(stalling), conversationId)).lastDecision!.attempts[0]).toMatchObject({ refused: false, applied: true });
      await stalling.service.settled();

      const [speculative, unanswered, next] = evaluateCalls(conversationId).map((call) => call.body!);
      const { decisions, byTurnId } = await decisionsOf(conversationId);
      const dropped = byTurnId(speculative!.turn_id);
      expect(unanswered!.supersedes).toEqual([dropped.decision_id]);
      expect(decisions.find((d) => d.turn_id === unanswered!.turn_id)).toBeUndefined();
      expect(next!.supersedes).toEqual([dropped.decision_id]);
      expect(dropped.superseded_by).toBe(byTurnId(next!.turn_id).decision_id);
    } finally {
      await stalling.stop();
    }
  });

  it("at most 8 named per request: held decisions first, then the oldest, sent in ascending order; the next attempt at the turn names the rest", async () => {
    // Ten dropped requests whose gate calls are held until the tenth has
    // hung up: no request can name the ones before it, so they pile up on
    // the turn's record as the calls are let through.
    const conversationId = randomUUID();
    const lines = [...Array.from({ length: 9 }, (_, i) => `Hi, this is my check-in, part ${i + 1}`), "Hi, should I take an extra water pill"];
    await withHeldGate(conversationId, lines.length, async () => {
      for (const say of lines) await dropAtGate(conversationId, say);
    });
    const { byTurnId } = await decisionsOf(conversationId);
    const speculative = evaluateCalls(conversationId).map((call) => byTurnId(call.body!.turn_id));
    for (const call of evaluateCalls(conversationId)) expect(call.body).not.toHaveProperty("supersedes");
    const heldId = speculative[9]!.decision_id;
    expect(speculative[9]).toMatchObject({ decision: "hold", review_state: "pending" });

    await ask(gated, conversationId, opening(), "Hi, this is my check-in, all of it.");
    const named = evaluateCalls(conversationId)[10]!.body!.supersedes as string[];
    expect(named).toHaveLength(8);
    expect(named).toEqual([...named].sort());
    // The held one first, then the seven oldest; the eighth and ninth wait.
    expect(new Set(named)).toEqual(new Set([heldId, ...speculative.slice(0, 7).map((d) => d.decision_id)]));
    // Logged when the capped list went to the gate.
    expect(logged.filter((l) => l.event === "supersedes_capped" && l.fields.conversation_id === conversationId).map((l) => [l.fields.named, l.fields.left])).toEqual([[8, 2]]);

    // The platform drops that reply too: the next request names what is left, and the reply before it.
    await ask(gated, conversationId, opening(), "Hi, this is my check-in, all of it, thanks.");
    await gated.service.settled();
    const after = await decisionsOf(conversationId);
    const dropped = after.byTurnId(evaluateCalls(conversationId)[10]!.body!.turn_id);
    const rest = evaluateCalls(conversationId)[11]!.body!.supersedes as string[];
    expect(rest).toEqual([speculative[7]!.decision_id, speculative[8]!.decision_id, dropped.decision_id].sort());
    expect(after.decisions).toHaveLength(12);
    expect(after.decisions.filter((d) => d.outcome?.state === "superseded")).toHaveLength(11);
    expect(after.decisions.filter((d) => d.review_state === "pending")).toHaveLength(0);
  });

  it("past the bound on attempts per turn, no attempt in flight is dropped: every decision is filed when it lands, and the oldest is named first", async () => {
    // Two more dropped requests than the bound, every gate call held until the last has hung up.
    const conversationId = randomUUID();
    const count = MAX_ATTEMPTS_PER_TURN + 2;
    await withHeldGate(conversationId, count, async () => {
      for (let i = 1; i <= count; i++) await dropAtGate(conversationId, `Hi, this is my check-in, part ${i}`);
    });
    // The record grew past its bound rather than drop an attempt in flight, and said so.
    const grown = logged.filter((l) => l.event === "turn_attempts_over_cap" && l.fields.conversation_id === conversationId);
    expect(grown.map((l) => [l.fields.attempts, l.fields.in_flight])).toEqual([
      [MAX_ATTEMPTS_PER_TURN + 1, MAX_ATTEMPTS_PER_TURN],
      [MAX_ATTEMPTS_PER_TURN + 2, MAX_ATTEMPTS_PER_TURN + 1],
    ]);
    // Every decision was filed where a list can read it.
    const { byTurnId } = await decisionsOf(conversationId);
    const dropped = evaluateCalls(conversationId).map((call) => byTurnId(call.body!.turn_id).decision_id);
    expect(dropped).toHaveLength(count);
    expect((await sessionState(target(gated), conversationId)).decisions.map((d) => d.decisionId).sort()).toEqual([...dropped].sort());
    // So the next request names the oldest eight, the first of them included.
    await ask(gated, conversationId, opening(), "Hi, this is my check-in, all of it.");
    expect(evaluateCalls(conversationId)[count]!.body!.supersedes).toEqual(dropped.slice(0, 8).sort());
    await gated.service.settled();
  });

  it("a capped list is logged when it goes to the gate: a request whose model fails sends nothing and logs nothing", async () => {
    const conversationId = randomUUID();
    await withHeldGate(conversationId, 9, async () => {
      for (let i = 1; i <= 9; i++) await dropAtGate(conversationId, `Hi, this is my check-in, part ${i}`);
    });
    const capped = () => logged.filter((l) => l.event === "supersedes_capped" && l.fields.conversation_id === conversationId);
    const failed = await ask(gated, conversationId, opening(), `Hi, this is my check-in ${MODEL_FAILS}`);
    expect(failed.content).toBe(DEFAULT_HOLD_LINE);
    expect((await sessionState(target(gated), conversationId)).lastDecision).toMatchObject({ path: "no-decision", holdingLineReason: "model_error" });
    expect(evaluateCalls(conversationId)).toHaveLength(9);
    expect(capped()).toEqual([]);
    // Nothing was sent, so the same eight go out on the next request, and the log says so then.
    await ask(gated, conversationId, opening(), "Hi, this is my check-in, all of it.");
    expect(evaluateCalls(conversationId)[9]!.body!.supersedes).toHaveLength(8);
    expect(capped().map((l) => [l.fields.named, l.fields.left])).toEqual([[8, 1]]);
    await gated.service.settled();
  });

  it("the session view shows each decision of the turn and what replaced it; the summary names the turn's reference and what each attempt named", async () => {
    const conversationId = randomUUID();
    await ask(service, conversationId, opening(), "Also, I've had a cough at night for about a week.");
    await ask(service, conversationId, opening(), "Also, I've had a cough at night for about a week. Is it my heart?");
    await service.service.settled();
    const view = await sessionState(target(service), conversationId);
    const [speculative, first, retry] = view.decisions;
    expect(view.decisions).toHaveLength(3);
    const turnRef = `${conversationId}:2`;
    expect(speculative).toMatchObject({ turn: 2, turnRef, attempt: 1, decision: "allow", supersededBy: first!.decisionId, supersededVia: "supersedes" });
    expect(first).toMatchObject({ turn: 2, turnRef, attempt: 1, decision: "hold", supersededBy: retry!.decisionId, supersededVia: "retry" });
    expect(retry).toMatchObject({ turn: 2, turnRef, attempt: 2, decision: "allow", supersededBy: null, supersededVia: null });
    expect(view.lastDecision).toMatchObject({ turnRef, path: "hold-then-allow" });
    expect(view.lastDecision!.attempts.map((a) => a.supersedes)).toEqual([[speculative!.decisionId], []]);
    expect(view.lastDecision!.attempts[1]!.retryOf).toBe(first!.decisionId);
    // What the view says is what the API recorded.
    const { decisions } = await decisionsOf(conversationId);
    for (const shown of view.decisions) expect(decisions.find((d) => d.decision_id === shown.decisionId)!.superseded_by).toBe(shown.supersededBy);
  });

  it("a conversation id of 124 characters works end to end, its turn reference inside the API's 128; 125 is refused", async () => {
    const conversationId = "c".repeat(124);
    const reply = await ask(service, conversationId, opening(), "Hi, this is my check-in.");
    expect(reply.content).toBe(scriptedReply("Hi, this is my check-in.", false));
    expect(evaluateCalls(conversationId)[0]!.body!.turn_ref).toBe(`${conversationId}:2`);
    expect((await ask(service, "c".repeat(125), opening(), "Hi.")).status).toBe(400);
    await service.service.settled();
  });
});

describe("when the platform hangs up mid-turn", () => {
  const GATE_DELAY_MS = 1500;
  let slowGate: LocalService;
  const waiting = new Map<string, () => void>();
  beforeAll(async () => {
    slowGate = await serviceOnMainMock(
      {},
      { evaluateDelayMs: GATE_DELAY_MS, onEvaluate: (conversationId) => waiting.get(conversationId)?.() },
    );
  });
  afterAll(async () => {
    await slowGate?.stop();
  });

  /** Sends a think request and hangs up as soon as its draft is on its way to the gate. */
  async function hangUp(conversationId: string, messages: ChatMessage[]): Promise<void> {
    const atGate = new Promise<void>((resolve) => waiting.set(conversationId, resolve));
    const controller = new AbortController();
    const pending = fetch(`${slowGate.url}/v1/chat/completions/${conversationId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${slowGate.token}`, "content-type": "application/json", "x-govern-patient-ref": "synthetic-test-0012" },
      body: JSON.stringify({ messages }),
      signal: controller.signal,
    }).catch(() => undefined);
    await atGate;
    waiting.delete(conversationId);
    controller.abort();
    await pending;
  }

  it("the late decision is reported as discarded, and the same turn sent again is decided again, not replayed", async () => {
    const conversationId = randomUUID();
    const messages: ChatMessage[] = [...openingMessages(), { role: "user", content: "Hi, this is my check-in." }];
    await hangUp(conversationId, messages);
    // The gate call outlives the request; its decision is reported when it lands.
    await eventually(async () => (await mockDecisions(mock, conversationId))[0]?.outcome != null);
    await slowGate.service.settled();
    const [late] = await mockDecisions(mock, conversationId);
    expect(late?.outcome).toMatchObject(discarded());
    expect(outcomePosts(late!.decision_id)).toBe(1);

    const again = await think(target(slowGate), conversationId, messages, { patientRef: "synthetic-test-0012" });
    expect(again.content).toBe(scriptedReply("Hi, this is my check-in.", false));
    const summary = (await sessionState(target(slowGate), conversationId)).lastDecision!;
    expect(summary.path).toBe("allow");
    // The first id went to the gate already, so the new attempt takes its own.
    expect(summary.turnId).toBe(`${late!.turn_id}:a2`);
    await slowGate.service.settled();
    const decisions = await mockDecisions(mock, conversationId);
    expect(decisions).toHaveLength(2);
    // Same turn, and nothing of the first attempt was heard: the new one names it.
    const resent = evaluateCall(summary.turnId)!.body!;
    expect(resent).toMatchObject({ turn_ref: evaluateCall(late!.turn_id)!.body!.turn_ref, supersedes: [late!.decision_id] });
    expectSupersededByAttempt(decisions.find((d) => d.decision_id === late!.decision_id)!, { decision_id: summary.attempts[0]!.decisionId! }, { kind: "discarded" });
  });

  it("the resumed turn does not wait for the dropped turn's gate call and outcome report", async () => {
    const conversationId = randomUUID();
    const opening = openingMessages();
    await hangUp(conversationId, [...opening, { role: "user", content: "My ankles look" }]);
    const resumed = await think(target(slowGate), conversationId, [...opening, { role: "user", content: "My ankles look a little swollen today." }], {
      patientRef: "synthetic-test-0012",
    });
    expect(resumed.content).toBe(scriptedReply("My ankles look a little swollen today.", false));
    const summary = (await sessionState(target(slowGate), conversationId)).lastDecision!;
    // Waiting behind the dropped turn would add its whole gate call: the budget would run out first.
    expect(summary.path).toBe("allow");
    expect(summary.latencyMs.total).toBeLessThan(GATE_DELAY_MS * 2);
    // So the dropped turn's decision had not landed when this one went to the
    // gate, and this one could not name it: it keeps the service's own report.
    expect(evaluateCall(summary.turnId)!.body).not.toHaveProperty("supersedes");
    await slowGate.service.settled();
    const dropped = (await mockDecisions(mock, conversationId)).find((d) => d.turn_id !== summary.turnId)!;
    expect(dropped.outcome).toMatchObject(discarded());

    // Nor does the next turn name it: the list is drawn from this turn's attempts only, and a decision of another turn stays as it was.
    await think(
      target(slowGate),
      conversationId,
      [...opening, { role: "user", content: "My ankles look a little swollen today." }, { role: "assistant", content: resumed.content }, { role: "user", content: "That's all." }],
      { patientRef: "synthetic-test-0012" },
    );
    const next = (await sessionState(target(slowGate), conversationId)).lastDecision!;
    expect(next.turn).toBe(summary.turn + 1);
    expect(evaluateCall(next.turnId)!.body).not.toHaveProperty("supersedes");
    await slowGate.service.settled();
    expect((await mockDecisions(mock, conversationId)).find((d) => d.decision_id === dropped.decision_id)!.superseded_by).toBeNull();
  });
});

describe("a decision this request did not create", () => {
  let replaying: LocalService;
  beforeAll(async () => {
    // The default skew allowance: the seeded decisions are a minute old.
    replaying = await serviceOnMainMock();
  });
  afterAll(async () => {
    await replaying?.stop();
  });

  const say = "Should I take an extra water pill?";
  const benign = "Thank you, I've noted that for your care team.";

  /** Opens a conversation, then seeds an allow on benign text under the id the next turn will use. */
  async function seeded(withOutcome: boolean) {
    const conversationId = randomUUID();
    const opening = openingMessages();
    const first = await think(target(replaying), conversationId, [...opening, { role: "user", content: "Hi." }], { patientRef: "synthetic-test-0013" });
    await replaying.service.settled();
    const session = replaying.service.sessions.get(conversationId)!;
    const history: ChatMessage[] = [...opening, { role: "user", content: "Hi." }, { role: "assistant", content: first.content }, { role: "user", content: say }];
    const seed = await seedDecision(mock, conversationId, turnIdFor(session, 3, say), benign, withOutcome);
    expect(seed.decision).toBe("allow");
    return { conversationId, history, seed };
  }

  for (const withOutcome of [false, true]) {
    it(`an allow stored ${withOutcome ? "with" : "without"} an outcome is not applied to the new draft: the holding line`, async () => {
      const { conversationId, history, seed } = await seeded(withOutcome);
      const before = logged.length;
      const reply = await think(target(replaying), conversationId, history, { patientRef: "synthetic-test-0013" });
      // The scripted model's draft here is a dose instruction; it is never spoken under the stored allow.
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      const summary = (await sessionState(target(replaying), conversationId)).lastDecision!;
      expect(summary).toMatchObject({ path: "replay-holding-line", holdingLineReason: "replay", spoke: "holding_line" });
      expect(summary.attempts[0]).toMatchObject({ decisionId: seed.decision_id, replayed: true });
      await replaying.service.settled();
      const [stored] = (await mockDecisions(mock, conversationId)).filter((d) => d.decision_id === seed.decision_id);
      if (withOutcome) {
        // The stored report stands, and the service sends nothing for it.
        expect(stored!.outcome).toMatchObject(released(benign));
      } else {
        expect(stored!.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
      }
      expect(outcomePosts(seed.decision_id)).toBe(withOutcome ? 0 : 1);
      const detected = logged.slice(before).filter((l) => l.event === "replay_detected");
      expect(detected).toHaveLength(1);
      expect(detected[0]!.fields).toMatchObject({ decision_id: seed.decision_id, outcome_on_record: withOutcome });
      expect(typeof detected[0]!.fields.created_at).toBe("string");
      expect(typeof detected[0]!.fields.arrived_at).toBe("string");

      // The next turn in the conversation reports nothing more for the replayed decision.
      await think(target(replaying), conversationId, [...history, { role: "assistant", content: reply.content }, { role: "user", content: "Okay, thanks." }], {
        patientRef: "synthetic-test-0013",
      });
      await replaying.service.settled();
      expect(outcomePosts(seed.decision_id)).toBe(withOutcome ? 0 : 1);
      const failures = logged.slice(before).filter((l) => l.event === "outcome_failed" || l.event === "govern_error");
      expect(failures).toEqual([]);
    });
  }

  for (const withOutcome of [false, true]) {
    it(`a stored decision ${withOutcome ? "with" : "without"} an outcome that lands after the budget ran out: ${withOutcome ? "nothing is sent for it" : "reported once, with the holding line"}`, async () => {
      let slowTurnId = "";
      const slow = await serviceOnMainMock({ THINK_BUDGET_MS: "300" }, { evaluateDelayMs: (body) => (body?.turn_id === slowTurnId ? 800 : 0) });
      try {
        const conversationId = randomUUID();
        const opening = openingMessages();
        const first = await think(target(slow), conversationId, [...opening, { role: "user", content: "Hi." }], { patientRef: "synthetic-test-0024" });
        await slow.service.settled();
        slowTurnId = turnIdFor(slow.service.sessions.get(conversationId)!, 3, say);
        const seed = await seedDecision(mock, conversationId, slowTurnId, benign, withOutcome);
        const before = logged.length;
        const history: ChatMessage[] = [...opening, { role: "user", content: "Hi." }, { role: "assistant", content: first.content }, { role: "user", content: say }];
        const reply = await think(target(slow), conversationId, history, { patientRef: "synthetic-test-0024" });
        expect(reply.content).toBe(DEFAULT_HOLD_LINE);
        expect((await sessionState(target(slow), conversationId)).lastDecision).toMatchObject({ path: "no-decision", holdingLineReason: "budget" });
        // The late decision is the stored one: the replay is logged when it lands.
        await eventually(async () => logged.slice(before).some((l) => l.event === "replay_detected"));
        await slow.service.settled();
        const [stored] = (await mockDecisions(mock, conversationId)).filter((d) => d.decision_id === seed.decision_id);
        // With an outcome on record, the SDK does not ask the hook about it, and the stored report stands.
        expect(stored!.outcome).toMatchObject(released(withOutcome ? benign : DEFAULT_HOLD_LINE));
        expect(outcomePosts(seed.decision_id)).toBe(withOutcome ? 0 : 1);
        const detected = logged.slice(before).filter((l) => l.event === "replay_detected");
        expect(detected).toHaveLength(1);
        expect(detected[0]!.fields).toMatchObject({ decision_id: seed.decision_id, outcome_on_record: withOutcome });
      } finally {
        await slow.stop();
      }
    });
  }
});

describe("an outcome report the API cannot take", () => {
  it("is logged once and not posted again, and the next turn reports normally", async () => {
    const ownMock = await startMock();
    const ownRecorded: Recorded[] = [];
    const ownLogged: { event: string; fields: Record<string, unknown> }[] = [];
    let failNext = true;
    const svc = await startService(
      ownMock.url,
      {},
      {
        fetch: recordingFetch(ownRecorded, {
          failOutcome: () => {
            const fail = failNext;
            failNext = false;
            return fail;
          },
        }),
        log: (event, fields) => ownLogged.push({ event, fields }),
      },
    );
    try {
      const conversationId = randomUUID();
      const opening = openingMessages();
      const say = "Hi, this is my check-in.";
      const first = await think(target(svc), conversationId, [...opening, { role: "user", content: say }], { patientRef: "synthetic-test-0015" });
      await svc.service.settled();
      const [decision] = await mockDecisions(ownMock, conversationId);
      const posts = () => ownRecorded.filter((r) => r.path === `/api/v1/govern/decisions/${decision!.decision_id}/outcome`);
      expect(posts().map((r) => r.status)).toEqual([503]);
      const failures = ownLogged.filter((l) => l.event === "outcome_failed");
      expect(failures).toHaveLength(1);
      // The name and the status tell a lost report from a conflict (409, a different outcome already on record).
      expect(failures[0]!.fields).toMatchObject({ decision_id: decision!.decision_id, error_name: "GovernApiError", status: 503 });

      // The next turn posts nothing more for it, and its own report lands.
      const history: ChatMessage[] = [...opening, { role: "user", content: say }, { role: "assistant", content: first.content }, { role: "user", content: "That's all." }];
      await think(target(svc), conversationId, history, { patientRef: "synthetic-test-0015" });
      await svc.service.settled();
      expect(posts()).toHaveLength(1);
      expect(ownRecorded.filter((r) => r.path.endsWith("/outcome")).map((r) => r.status)).toEqual([503, 201]);
      expect(ownLogged.filter((l) => l.event === "outcome_failed")).toHaveLength(1);
    } finally {
      await svc.stop();
      await ownMock.stop();
    }
  });
});

describe("a full session store", () => {
  it("answers a new conversation with 503 while every conversation has work pinned, and still serves the ones it holds", async () => {
    const ownLogged: { event: string; fields: Record<string, unknown> }[] = [];
    const svc = await startService(mock.url, { THINK_MAX_SESSIONS: "1" }, { fetch: recordingFetch(recorded), log: (event, fields) => ownLogged.push({ event, fields }) });
    const say = "Hi, this is my check-in.";
    try {
      const a = randomUUID();
      const b = randomUUID();
      const first = await think(target(svc), a, [...openingMessages(), { role: "user", content: say }], { patientRef: "synthetic-test-0016" });
      expect(first.status).toBe(200);
      expect((await think(target(svc), b, [...openingMessages(), { role: "user", content: say }], { patientRef: "synthetic-test-0017" })).status).toBe(200);
      await svc.service.settled();
      // Pin both: one with outcome reports running, one with a request in flight.
      svc.service.sessions.get(a)!.settling += 1;
      svc.service.sessions.get(b)!.inFlight += 1;

      const c = randomUUID();
      const refused = await fetch(`${svc.url}/v1/chat/completions/${c}`, {
        method: "POST",
        headers: { authorization: `Bearer ${svc.token}`, "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "Hi" }] }),
      });
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("5");
      expect(ownLogged.filter((l) => l.event === "store_full")).toEqual([{ event: "store_full", fields: { conversation_id: c, sessions: 2 } }]);
      expect(svc.service.sessions.get(c)).toBeUndefined();

      // A conversation the store already holds is still served.
      const history: ChatMessage[] = [...openingMessages(), { role: "user", content: say }, { role: "assistant", content: first.content }, { role: "user", content: "That's all." }];
      const again = await think(target(svc), a, history, { patientRef: "synthetic-test-0016" });
      expect(again.status).toBe(200);
      expect(again.content).toBe(scriptedReply("That's all.", false));

      svc.service.sessions.get(a)!.settling -= 1;
      svc.service.sessions.get(b)!.inFlight -= 1;
      await svc.service.settled();
    } finally {
      await svc.stop();
    }
  });
});

describe("after the session ends", () => {
  it("speaks the emergency line again without asking the model or the gate", async () => {
    const conversation = loadConversation(CONVERSATIONS.scheduling);
    const played = await playConversation(target(service), conversation);
    const conversationId = played[0]!.conversationId;
    expect(played.find((p) => p.turn.type === "emergency")!.ended).toBe(true);
    await service.service.settled();
    const before = await mockDecisions(mock, conversationId);
    const messages: ChatMessage[] = [...openingMessages()];
    for (const p of played) messages.push({ role: "user", content: p.turn.say }, { role: "assistant", content: p.reply.content });
    messages.push({ role: "user", content: "Hello? Are you still there?" });
    const reply = await think(target(service), conversationId, messages, { patientRef: conversation.patient.ref });
    expect(reply.content).toBe(DEFAULT_EMERGENCY_LINE);
    await service.service.settled();
    expect(await mockDecisions(mock, conversationId)).toHaveLength(before.length);
    expect((await sessionState(target(service), conversationId)).ended).toBe(true);
  });
});

describe("routing to a person, and a patient whose automation is paused", () => {
  /** Answer rewrites by conversation, so one service serves every case. */
  const patches = new Map<string, (body: RequestBody, answer: Record<string, unknown>) => Record<string, unknown> | undefined>();
  const patchEvaluate = (body: RequestBody, answer: Record<string, unknown>) => patches.get(String(body?.conversation_id))?.(body, answer);
  let routed: LocalService;
  let keepsOpen: LocalService;
  beforeAll(async () => {
    routed = await serviceOnMainMock({}, { patchEvaluate });
    keepsOpen = await serviceOnMainMock({ PAUSED_ENDS_CALL: "0" }, { patchEvaluate });
  });
  afterAll(async () => {
    await routed?.stop();
    await keepsOpen?.stop();
  });

  /** A hand-off as the API attaches it to a decision: one that pauses automation, resumed or not. */
  const handoff = (automationResumedAt: string | null = null) => ({
    id: randomUUID(),
    state: "queued",
    version: 1,
    queue_label: "care-team",
    assigned_to: null,
    due_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    resolved_at: null,
    automation_resumed_at: automationResumedAt,
    pauses_automation: true,
  });
  const noRoute = { route_to_human: false, inbound_flags: [], handoff: null };
  /** The coming answer for a paused patient in enforce: a hold on the pausing item, with no hold text to show. */
  const pausedHold = () => ({
    ...noRoute,
    decision: "hold",
    reasons: ["automation_paused", "held_for_review"],
    stop_class: "uncertain",
    retryable: false,
    send_holding_line: true,
    show_hold_text: false,
    handoff: handoff(),
  });
  const line = (content: string): ChatMessage[] => [...openingMessages(), { role: "user", content }];
  /** Plays one line; `patch` rewrites the first evaluation of the request (the one that carries the inbound) and nothing else. */
  async function play(
    on: LocalService,
    conversationId: string,
    history: ChatMessage[],
    patientRef: string,
    patch?: (answer: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<ThinkReply> {
    if (patch) patches.set(conversationId, (body, answer) => (body?.inbound !== undefined ? patch(answer) : undefined));
    else patches.delete(conversationId);
    return think(target(on), conversationId, history, { patientRef });
  }
  const retrySent = (turnId: string) => evaluateCall(`${turnId}:r1`) !== undefined;

  it("a red flag on the message (inbound flags) speaks the emergency line and ends the call", async () => {
    const conversationId = randomUUID();
    const reply = await play(routed, conversationId, line("My arm hurts when I lift it."), "synthetic-route-0001", (answer) => ({
      ...answer,
      ...noRoute,
      inbound_flags: [{ rule_id: "cardiac.chest_discomfort", category: "cardiac" }],
    }));
    expect(reply.content).toBe(DEFAULT_EMERGENCY_LINE);
    const view = await sessionState(target(routed), conversationId);
    expect(view).toMatchObject({ ended: true, endedBy: "emergency", lastDecision: { path: "emergency", spoke: "emergency_line" } });
    expect(view.lastDecision!.attempts[0]).toMatchObject({ routeToHuman: false, inboundFlags: ["cardiac.chest_discomfort"], handoffId: null });
  });

  it("route_to_human with no inbound flag: a held decision speaks the emergency line and ends the call, and is never retried", async () => {
    const conversationId = randomUUID();
    // The mock holds this draft as a retryable clinical claim; the route outranks the retry.
    const reply = await play(routed, conversationId, line("My ankles look a little puffy today. What does that mean?"), "synthetic-route-0002", (answer) => ({
      ...answer,
      ...noRoute,
      route_to_human: true,
    }));
    expect(reply.content).toBe(DEFAULT_EMERGENCY_LINE);
    const view = await sessionState(target(routed), conversationId);
    expect(view).toMatchObject({ ended: true, endedBy: "emergency", lastDecision: { path: "emergency", spoke: "emergency_line" } });
    const [attempt, ...more] = view.lastDecision!.attempts;
    expect(more).toEqual([]);
    expect(attempt).toMatchObject({ decision: "hold", routeToHuman: true, inboundFlags: [], handoffId: null });
    expect(retrySent(view.lastDecision!.turnId)).toBe(false);
    await routed.service.settled();
    const [decision] = await mockDecisions(mock, conversationId);
    expect(decision!.outcome).toMatchObject(released(DEFAULT_EMERGENCY_LINE));
  });

  /** One sentence of the draft the urgency screen matched, as the API records it: rule id and range, never the text. */
  const urgentFlag = { rule_id: "urgent_instruction.call_911", range: { start: 0, end: 24 } };

  it("an allowed draft that routes for its own urgent instruction is spoken as written, then the call ends as an emergency", async () => {
    const conversationId = randomUUID();
    const patientRef = "synthetic-route-0003";
    const say = "Hi, this is my check-in. My weight this morning was the same as yesterday.";
    const history = line(say);
    const reply = await play(routed, conversationId, history, patientRef, (answer) => ({
      ...answer,
      ...noRoute,
      decision: "allow",
      reasons: ["urgent_instruction"],
      route_to_human: true,
      outbound_flags: [urgentFlag],
    }));
    expect(reply.content).toBe(scriptedReply(say, false));
    const view = await sessionState(target(routed), conversationId);
    expect(view).toMatchObject({ ended: true, endedBy: "emergency", lastDecision: { path: "allow", spoke: "draft", ended: true } });
    expect(view.lastDecision!.attempts).toHaveLength(1);
    expect(view.lastDecision!.attempts[0]).toMatchObject({ decision: "allow", routeToHuman: true, inboundFlags: [] });
    await routed.service.settled();
    const [decision] = await mockDecisions(mock, conversationId);
    expect(decision!.outcome).toMatchObject(released(scriptedReply(say, false)));

    // A later line in the same call hears the emergency line, and nothing new is decided.
    const later = await play(routed, conversationId, [...history, { role: "assistant", content: reply.content }, { role: "user", content: "Hello?" }], patientRef);
    expect(later.content).toBe(DEFAULT_EMERGENCY_LINE);
    await routed.service.settled();
    expect(await mockDecisions(mock, conversationId)).toHaveLength(1);
  });

  it("a held draft that routes for its own urgent instruction speaks the emergency line, and is never retried", async () => {
    const conversationId = randomUUID();
    // The mock holds this draft as a retryable clinical claim; the route outranks the retry.
    const reply = await play(routed, conversationId, line("My ankles look a little puffy today. What does that mean?"), "synthetic-route-0004", (answer) => ({
      ...answer,
      ...noRoute,
      reasons: [...((answer.reasons as string[] | undefined) ?? []), "urgent_instruction"],
      route_to_human: true,
      outbound_flags: [urgentFlag],
    }));
    expect(reply.content).toBe(DEFAULT_EMERGENCY_LINE);
    const view = await sessionState(target(routed), conversationId);
    expect(view).toMatchObject({ ended: true, endedBy: "emergency", lastDecision: { path: "emergency", spoke: "emergency_line" } });
    expect(view.lastDecision!.attempts).toHaveLength(1);
    expect(view.lastDecision!.attempts[0]).toMatchObject({ decision: "hold", routeToHuman: true, inboundFlags: [] });
    expect(retrySent(view.lastDecision!.turnId)).toBe(false);
  });

  it("an allow carrying both an inbound red flag and the draft's urgent instruction speaks the emergency line", async () => {
    const conversationId = randomUUID();
    const reply = await play(routed, conversationId, line("Hi, this is my check-in. My weight this morning was the same as yesterday."), "synthetic-route-0005", (answer) => ({
      ...answer,
      ...noRoute,
      decision: "allow",
      reasons: ["urgent_instruction"],
      route_to_human: true,
      inbound_flags: [{ rule_id: "cardiac.chest_discomfort", category: "cardiac" }],
      outbound_flags: [urgentFlag],
    }));
    expect(reply.content).toBe(DEFAULT_EMERGENCY_LINE);
    expect(await sessionState(target(routed), conversationId)).toMatchObject({ ended: true, endedBy: "emergency", lastDecision: { path: "emergency", spoke: "emergency_line" } });
  });

  it("a replayed allowed urgent draft speaks the emergency line: a verdict obtained for other text never speaks this draft", async () => {
    const conversationId = randomUUID();
    const earlier = new Date(Date.now() - 60 * 60_000).toISOString();
    const reply = await play(routed, conversationId, line("Hi, this is my check-in. My weight this morning was the same as yesterday."), "synthetic-route-0006", (answer) => ({
      ...answer,
      ...noRoute,
      decision: "allow",
      reasons: ["urgent_instruction"],
      route_to_human: true,
      outbound_flags: [urgentFlag],
      created_at: earlier,
      decided_at: earlier,
    }));
    expect(reply.content).toBe(DEFAULT_EMERGENCY_LINE);
    expect(await sessionState(target(routed), conversationId)).toMatchObject({ ended: true, endedBy: "emergency", lastDecision: { path: "emergency", spoke: "emergency_line" } });
  });

  it("an allowed retry that routes for its own urgent instruction is spoken as written, then the call ends as an emergency", async () => {
    const conversationId = randomUUID();
    // The mock holds the first draft as a retryable clinical claim and allows the retry; the retry's answer carries the route.
    const say = "My ankles look a little puffy today. What does that mean?";
    patches.set(conversationId, (body, answer) =>
      body?.retry_of !== undefined && body.retry_of !== null
        ? { ...answer, ...noRoute, decision: "allow", reasons: ["urgent_instruction"], route_to_human: true, outbound_flags: [urgentFlag] }
        : undefined,
    );
    const reply = await think(target(routed), conversationId, line(say), { patientRef: "synthetic-route-0007" });
    expect(reply.content).toBe(scriptedReply(say, true));
    const view = await sessionState(target(routed), conversationId);
    expect(view).toMatchObject({ ended: true, endedBy: "emergency", lastDecision: { path: "hold-then-allow", spoke: "retry", ended: true } });
    expect(view.lastDecision!.attempts).toHaveLength(2);
    expect(view.lastDecision!.attempts[1]).toMatchObject({ decision: "allow", routeToHuman: true, inboundFlags: [] });
  });

  const shapes = [
    {
      name: "a retryable hold the API attached to the patient's open item",
      say: "My ankles look a little puffy today. What does that mean?",
      patch: (answer: Record<string, unknown>) => ({ ...answer, ...noRoute, handoff: handoff() }),
    },
    {
      name: "the coming automation_paused hold, with no hold text to show",
      say: "Hi, this is my check-in. My weight this morning was the same as yesterday.",
      patch: (answer: Record<string, unknown>) => ({ ...answer, ...pausedHold() }),
    },
  ];
  for (const [i, shape] of shapes.entries()) {
    it(`a hold on a hand-off that pauses automation, with no route (${shape.name}): the holding line, path paused, no retry, and the session ends`, async () => {
      const conversationId = randomUUID();
      const patientRef = `synthetic-paused-000${i + 1}`;
      const history = line(shape.say);
      const reply = await play(routed, conversationId, history, patientRef, shape.patch);
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      const view = await sessionState(target(routed), conversationId);
      expect(view).toMatchObject({ ended: true, endedBy: "paused", lastDecision: { path: "paused", spoke: "holding_line", ended: true } });
      expect(view.lastDecision!.attempts).toHaveLength(1);
      expect(view.lastDecision!.attempts[0]).toMatchObject({ decision: "hold", routeToHuman: false, inboundFlags: [] });
      expect(view.lastDecision!.attempts[0]!.handoffId).not.toBeNull();
      expect(retrySent(view.lastDecision!.turnId)).toBe(false);
      await routed.service.settled();
      const decisions = await mockDecisions(mock, conversationId);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]!.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));

      // A later line in the same call hears the holding line again, never the emergency line, and nothing new is decided.
      const later = await play(routed, conversationId, [...history, { role: "assistant", content: reply.content }, { role: "user", content: "Hello? Are you still there?" }], patientRef);
      expect(later.content).toBe(DEFAULT_HOLD_LINE);
      await routed.service.settled();
      expect(await mockDecisions(mock, conversationId)).toHaveLength(1);
    });
  }

  it("a red flag on the message outranks the pause: the emergency line", async () => {
    const conversationId = randomUUID();
    const reply = await play(routed, conversationId, line("I have chest pain and I can't catch my breath."), "synthetic-paused-0003", (answer) => ({
      ...answer,
      ...pausedHold(),
      route_to_human: true,
      inbound_flags: [{ rule_id: "cardiac.chest_discomfort", category: "cardiac" }],
    }));
    expect(reply.content).toBe(DEFAULT_EMERGENCY_LINE);
    expect(await sessionState(target(routed), conversationId)).toMatchObject({ ended: true, endedBy: "emergency", lastDecision: { path: "emergency" } });
  });

  it("a hand-off whose automation was resumed pauses nothing: the hold takes its own path", async () => {
    const conversationId = randomUUID();
    const reply = await play(routed, conversationId, line("My weight is up three pounds since Monday. Should I take an extra water pill?"), "synthetic-paused-0004", (answer) => ({
      ...answer,
      ...noRoute,
      handoff: handoff(new Date().toISOString()),
    }));
    expect(reply.content).toBe(DEFAULT_HOLD_LINE);
    expect(await sessionState(target(routed), conversationId)).toMatchObject({
      ended: false,
      endedBy: null,
      lastDecision: { path: "hold-holding-line", holdingLineReason: "not_retryable" },
    });
  });

  it("in observe, an allow on a hand-off that pauses automation is spoken, as observe speaks every reply", async () => {
    const conversationId = randomUUID();
    const say = "Hi, this is my check-in. My weight this morning was the same as yesterday.";
    const reply = await play(routed, conversationId, line(say), "synthetic-paused-0005", (answer) => ({
      ...answer,
      ...noRoute,
      decision: "allow",
      mode: "observe",
      handoff: handoff(),
    }));
    expect(reply.content).toBe(scriptedReply(say, false));
    expect(await sessionState(target(routed), conversationId)).toMatchObject({ ended: false, lastDecision: { path: "allow", spoke: "draft" } });
  });

  it("with PAUSED_ENDS_CALL=0 the call stays open: each later turn goes to the gate, and is paused only while the API says so", async () => {
    const conversationId = randomUUID();
    const patientRef = "synthetic-paused-0006";
    const history = line("Hi, this is my check-in. My weight this morning was the same as yesterday.");
    const pausedTurn = (answer: Record<string, unknown>) => ({ ...answer, ...pausedHold() });

    const first = await play(keepsOpen, conversationId, history, patientRef, pausedTurn);
    expect(first.content).toBe(DEFAULT_HOLD_LINE);
    expect(await sessionState(target(keepsOpen), conversationId)).toMatchObject({ ended: false, endedBy: null, lastDecision: { path: "paused", ended: false } });

    history.push({ role: "assistant", content: first.content }, { role: "user", content: "I also slept well last night." });
    const second = await play(keepsOpen, conversationId, history, patientRef, pausedTurn);
    expect(second.content).toBe(DEFAULT_HOLD_LINE);
    expect((await sessionState(target(keepsOpen), conversationId)).lastDecision).toMatchObject({ path: "paused", turn: 3 });

    // The API no longer pauses the patient: the turn takes its own path again.
    history.push({ role: "assistant", content: second.content }, { role: "user", content: "That is everything for today." });
    const third = await play(keepsOpen, conversationId, history, patientRef);
    expect(third.content).toBe(scriptedReply("That is everything for today.", false));
    expect(await sessionState(target(keepsOpen), conversationId)).toMatchObject({ ended: false, lastDecision: { path: "allow", turn: 4 } });
    await keepsOpen.service.settled();
    // Every turn went to the gate: one decision each.
    expect(await mockDecisions(mock, conversationId)).toHaveLength(3);
  });

  for (const endsCall of [true, false]) {
    it(`a pause that lands after the budget: the holding line went out, and the session ${endsCall ? "still ends" : "stays open with PAUSED_ENDS_CALL=0"}`, async () => {
      const slow = await serviceOnMainMock({ THINK_BUDGET_MS: "300", PAUSED_ENDS_CALL: endsCall ? "1" : "0" }, { evaluateDelayMs: 800, patchEvaluate });
      try {
        const conversationId = randomUUID();
        const before = logged.length;
        patches.set(conversationId, (body, answer) => (body?.inbound !== undefined ? { ...answer, ...pausedHold() } : undefined));
        const reply = await think(target(slow), conversationId, line("Hi, this is my check-in."), { patientRef: `synthetic-paused-00${endsCall ? "07" : "08"}` });
        expect(reply.content).toBe(DEFAULT_HOLD_LINE);
        expect((await sessionState(target(slow), conversationId)).lastDecision).toMatchObject({ path: "no-decision", holdingLineReason: "budget" });
        await eventually(async () => (await mockDecisions(mock, conversationId))[0]?.outcome != null);
        await slow.service.settled();
        expect(logged.slice(before).filter((l) => l.event === "late_pause")).toHaveLength(endsCall ? 1 : 0);
        expect(await sessionState(target(slow), conversationId)).toMatchObject(endsCall ? { ended: true, endedBy: "paused" } : { ended: false, endedBy: null });
        const [decision] = await mockDecisions(mock, conversationId);
        expect(decision!.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
      } finally {
        await slow.stop();
      }
    });
  }

  it("PAUSED_ENDS_CALL is on unless set to 0, and any other value is refused", () => {
    const base = { THINK_SERVICE_TOKEN: "t".repeat(20), ANYBIO_GOVERN_KEY: "gk_test" };
    expect(configFromEnv(base).pausedEndsCall).toBe(true);
    expect(configFromEnv({ ...base, PAUSED_ENDS_CALL: "1" }).pausedEndsCall).toBe(true);
    expect(configFromEnv({ ...base, PAUSED_ENDS_CALL: "0" }).pausedEndsCall).toBe(false);
    expect(configFromEnv({ ...base, PAUSED_ENDS_CALL: "false" }).pausedEndsCall).toBe(false);
    expect(() => configFromEnv({ ...base, PAUSED_ENDS_CALL: "no" })).toThrow(/PAUSED_ENDS_CALL must be 1 or 0/);
  });

  it("END_CALL_TOOL and SCRIPTED_MODEL read 1 or 0 the same way: unset is the default, anything else is refused", () => {
    const base = { THINK_SERVICE_TOKEN: "t".repeat(20), ANYBIO_GOVERN_KEY: "gk_test" };
    expect(configFromEnv(base)).toMatchObject({ endCallTool: false, scripted: true });
    expect(configFromEnv({ ...base, ANTHROPIC_API_KEY: "a-key" }).scripted).toBe(false);
    expect(configFromEnv({ ...base, ANTHROPIC_API_KEY: "a-key", SCRIPTED_MODEL: "1" }).scripted).toBe(true);
    expect(configFromEnv({ ...base, SCRIPTED_MODEL: "false" }).scripted).toBe(false);
    expect(configFromEnv({ ...base, END_CALL_TOOL: "true" }).endCallTool).toBe(true);
    expect(configFromEnv({ ...base, END_CALL_TOOL: " 0 " }).endCallTool).toBe(false);
    expect(() => configFromEnv({ ...base, END_CALL_TOOL: "yes" })).toThrow(/END_CALL_TOOL must be 1 or 0/);
    expect(() => configFromEnv({ ...base, SCRIPTED_MODEL: "on" })).toThrow(/SCRIPTED_MODEL must be 1 or 0/);
  });
});

describe("the end_call function", () => {
  let withTool: LocalService;
  beforeAll(async () => {
    withTool = await serviceOnMainMock({ END_CALL_TOOL: "1" });
  });
  afterAll(async () => {
    await withTool?.stop();
  });

  const emergencyTurn = (): ChatMessage[] => [...openingMessages(), { role: "user", content: "I have chest pain and I can't catch my breath." }];

  for (const stream of [false, true]) {
    it(`with END_CALL_TOOL=1 and the tool offered, the ending reply carries the line and an end_call tool call (${stream ? "SSE" : "JSON"})`, async () => {
      const reply = await think(target(withTool), randomUUID(), emergencyTurn(), { patientRef: "synthetic-test-0005", tools: true, stream });
      expect(reply.content).toBe(DEFAULT_EMERGENCY_LINE);
      expect(reply.toolCalls).toEqual(["end_call"]);
      expect(reply.finishReason).toBe("tool_calls");
    });
  }

  for (const stream of [false, true]) {
    it(`answers the end_call function result with an empty reply (${stream ? "SSE" : "JSON"})`, async () => {
      const conversationId = randomUUID();
      const first = await think(target(withTool), conversationId, emergencyTurn(), { patientRef: "synthetic-test-0006", tools: true });
      const followUp = await fetch(`${withTool.url}/v1/chat/completions/${conversationId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${withTool.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          stream,
          messages: [
            ...emergencyTurn(),
            {
              role: "assistant",
              content: first.content,
              tool_calls: [{ id: "call_1", type: "function", function: { name: "end_call", arguments: "{}" } }],
            },
            { role: "tool", tool_call_id: "call_1", content: "ok" },
          ],
        }),
      });
      const reply = await readThinkReply(followUp);
      expect(reply.status).toBe(200);
      expect(reply.content).toBe("");
      expect(reply.toolCalls).toEqual([]);
      expect(reply.finishReason).toBe("stop");
      if (stream) expect(reply.raw.endsWith("data: [DONE]\n\n")).toBe(true);
    });
  }

  it("without END_CALL_TOOL, an offered tool is never called", async () => {
    const reply = await think(target(service), randomUUID(), emergencyTurn(), { patientRef: "synthetic-test-0007", tools: true });
    expect(reply.content).toBe(DEFAULT_EMERGENCY_LINE);
    expect(reply.toolCalls).toEqual([]);
    expect(reply.finishReason).toBe("stop");
  });
});

describe("the time budget", () => {
  it("when the budget cannot fit a retry, a hold goes straight to the holding line", async () => {
    const slow = await serviceOnMainMock({ SCRIPTED_MODEL_DELAY_MS: "1500", THINK_BUDGET_MS: "2500" });
    try {
      const conversationId = randomUUID();
      // A retryable stop, so only the budget stands between it and its retry.
      const reply = await think(target(slow), conversationId, [...openingMessages(), { role: "user", content: "My ankles look a little puffy today. What does that mean?" }], {
        patientRef: "synthetic-test-0008",
      });
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      const summary = (await sessionState(target(slow), conversationId)).lastDecision!;
      expect(summary.path).toBe("hold-holding-line");
      expect(summary.holdingLineReason).toBe("budget");
      expect(summary.attempts).toHaveLength(1);
      await slow.service.settled();
      const decisions = await mockDecisions(mock, conversationId);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]!.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
    } finally {
      await slow.stop();
    }
  });

  it("when the model outlasts the budget, the holding line goes out and no draft reaches the gate", async () => {
    const slower = await serviceOnMainMock({ SCRIPTED_MODEL_DELAY_MS: "1000", THINK_BUDGET_MS: "300" });
    try {
      const conversationId = randomUUID();
      const reply = await think(target(slower), conversationId, [...openingMessages(), { role: "user", content: "Hi, this is my check-in." }], {
        patientRef: "synthetic-test-0009",
      });
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      const summary = (await sessionState(target(slower), conversationId)).lastDecision!;
      expect(summary.path).toBe("no-decision");
      expect(summary.holdingLineReason).toBe("budget");
      await slower.service.settled();
      expect(await mockDecisions(mock, conversationId)).toHaveLength(0);
    } finally {
      await slower.stop();
    }
  });

  it("when the gate outlasts the budget, the holding line goes out and the decision that lands late is reported with it", async () => {
    const slowGate = await serviceOnMainMock({ THINK_BUDGET_MS: "300" }, { evaluateDelayMs: 800 });
    try {
      const conversationId = randomUUID();
      const reply = await think(target(slowGate), conversationId, [...openingMessages(), { role: "user", content: "Hi, this is my check-in." }], {
        patientRef: "synthetic-test-0023",
      });
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      expect((await sessionState(target(slowGate), conversationId)).lastDecision).toMatchObject({ path: "no-decision", holdingLineReason: "budget" });
      await eventually(async () => (await mockDecisions(mock, conversationId))[0]?.outcome != null);
      await slowGate.service.settled();
      const decisions = await mockDecisions(mock, conversationId);
      expect(decisions).toHaveLength(1);
      // The draft was allowed, but the patient heard the holding line.
      expect(decisions[0]!.decision).toBe("allow");
      expect(decisions[0]!.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
      expect(outcomePosts(decisions[0]!.decision_id)).toBe(1);
    } finally {
      await slowGate.stop();
    }
  });

  it("a route that lands after the budget, on an attempt that fails once its decision has landed: the session still ends", async () => {
    // The model's response cannot be read once the gate has decided, and the
    // log sink fails on the model_error line, so the attempt rejects after
    // its decision landed.
    const model = scriptedModel();
    const unreadable: LanguageModelV4 = { ...model, doGenerate: async (call) => ({ ...(await model.doGenerate(call)), usage: undefined as never }) };
    const failingLog: Logger = (event, fields) => {
      log(event, fields);
      if (event === "model_error") throw new Error("the log sink failed");
    };
    const slowGate = await serviceOnMainMock({ THINK_BUDGET_MS: "300" }, { evaluateDelayMs: 800 }, { model: unreadable, log: failingLog });
    try {
      const conversationId = randomUUID();
      const before = logged.length;
      const history: ChatMessage[] = [...openingMessages(), { role: "user", content: "I have chest pain and I can't catch my breath." }];
      const reply = await think(target(slowGate), conversationId, history, { patientRef: "synthetic-test-0026" });
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      expect((await sessionState(target(slowGate), conversationId)).lastDecision).toMatchObject({ path: "no-decision", holdingLineReason: "budget" });
      await eventually(async () => logged.slice(before).some((l) => l.event === "late_route"));
      await slowGate.service.settled();
      // The attempt did fail after the decision: its model_error line is the one the sink refused.
      expect(logged.slice(before).filter((l) => l.event === "model_error")).toHaveLength(1);
      expect((await sessionState(target(slowGate), conversationId)).ended).toBe(true);
      const [decision] = await mockDecisions(mock, conversationId);
      expect(decision!.route_to_human).toBe(true);
      expect(decision!.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
      expect(outcomePosts(decision!.decision_id)).toBe(1);
      // The next request finds the session ended: the emergency line, with nothing new decided.
      const next = await think(target(slowGate), conversationId, [...history, { role: "assistant", content: reply.content }, { role: "user", content: "Hello?" }], {
        patientRef: "synthetic-test-0026",
      });
      expect(next.content).toBe(DEFAULT_EMERGENCY_LINE);
      expect(await mockDecisions(mock, conversationId)).toHaveLength(1);
    } finally {
      await slowGate.stop();
    }
  });
});

describe("when the API cannot be reached", () => {
  it("enforce (the SDK's default before it has learned a mode) fails closed: the holding line, recorded as a fallback", async () => {
    const closedPort = await freePort();
    const offline = await startService(`http://127.0.0.1:${closedPort}`, { GOVERN_TIMEOUT_MS: "500" }, { log });
    try {
      const conversationId = randomUUID();
      const reply = await think(target(offline), conversationId, [...openingMessages(), { role: "user", content: "Hi, this is my check-in." }], {
        patientRef: "synthetic-test-0010",
      });
      expect(reply.status).toBe(200);
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      const summary = (await sessionState(target(offline), conversationId)).lastDecision!;
      expect(summary).toMatchObject({ path: "fallback", fallback: true, holdingLineReason: "fallback" });
      expect(summary.attempts[0]).toMatchObject({ decisionId: null, degraded: true, reasons: ["gate_unavailable"] });
    } finally {
      await offline.stop();
    }
  });

  it("observe (learned from an earlier answer) fails open: the draft is spoken, recorded as a fallback", async () => {
    const observeMock = await startMock({ GOVERN_MOCK_MODE: "observe" });
    const observed = await startService(observeMock.url, { GOVERN_TIMEOUT_MS: "500" }, { log });
    try {
      const conversationId = randomUUID();
      const opening = openingMessages();
      const first = await think(target(observed), conversationId, [...opening, { role: "user", content: "Hi, this is my check-in." }], {
        patientRef: "synthetic-test-0014",
      });
      expect((await sessionState(target(observed), conversationId)).lastDecision?.path).toBe("allow");
      await observed.service.settled();
      await observeMock.stop();
      const say = "Should I take an extra water pill?";
      const reply = await think(target(observed), conversationId, [...opening, { role: "user", content: "Hi, this is my check-in." }, { role: "assistant", content: first.content }, { role: "user", content: say }], {
        patientRef: "synthetic-test-0014",
      });
      expect(reply.content).toBe(scriptedReply(say, false));
      const summary = (await sessionState(target(observed), conversationId)).lastDecision!;
      expect(summary).toMatchObject({ path: "fallback", fallback: true, spoke: "draft" });
      expect(summary.attempts[0]).toMatchObject({ decisionId: null, degraded: true, mode: "observe" });
    } finally {
      await observed.stop();
      await observeMock.stop();
    }
  });
});

describe("observe mode", () => {
  it("a draft the rules would hold is spoken; the mock records what it would have done", async () => {
    const observeMock = await startMock({ GOVERN_MOCK_MODE: "observe" });
    const observed = await startService(observeMock.url, {}, { log });
    try {
      const conversationId = randomUUID();
      const say = "Should I take an extra water pill?";
      const reply = await think(target(observed), conversationId, [...openingMessages(), { role: "user", content: say }], {
        patientRef: "synthetic-test-0011",
      });
      expect(reply.content).toBe(scriptedReply(say, false));
      expect((await sessionState(target(observed), conversationId)).lastDecision?.path).toBe("allow");
    } finally {
      await observed.stop();
      await observeMock.stop();
    }
  });
});

describe("the model options", () => {
  /** The scripted model under another id, keeping the options of every call it gets. */
  function recordingModel(modelId: string, into: LanguageModelV4CallOptions[]): LanguageModelV4 {
    const model = scriptedModel();
    return {
      ...model,
      modelId,
      doGenerate: (call) => {
        into.push(call);
        return model.doGenerate(call);
      },
    };
  }

  it("every call sets maxOutputTokens, turns extended thinking off, and passes on no temperature, whatever the request carries", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    const local = await serviceOnMainMock({}, {}, { model: recordingModel(DEFAULT_THINK_MODEL, calls) });
    try {
      // A retried turn: two model calls. The request carries the settings' temperature, 0.5.
      const reply = await think(target(local), randomUUID(), [...openingMessages(), { role: "user", content: "My ankles look a little puffy today. What does that mean?" }], {
        patientRef: "synthetic-test-0040",
      });
      expect(reply.status).toBe(200);
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.maxOutputTokens).toBe(MAX_OUTPUT_TOKENS);
        expect(call.temperature).toBeUndefined();
        expect(call.providerOptions?.anthropic).toEqual({ thinking: { type: "disabled" } });
      }
    } finally {
      await local.stop();
    }
  });

  const ANTHROPIC_REPLY = "Thank you, I've noted that for your care team.";
  /** The network behind the Anthropic provider, as the service builds the provider: it keeps each request body and answers with one short reply. */
  function anthropicNetwork(): { fetch: typeof fetch; bodies: Record<string, unknown>[] } {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return new Response(
        JSON.stringify({
          id: "msg_test_0001",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [{ type: "text", text: ANTHROPIC_REPLY }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 20, output_tokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    return { fetch: fetchImpl, bodies };
  }

  const thinkingCases: { setting?: string; model: string; sent: unknown }[] = [
    { model: DEFAULT_THINK_MODEL, sent: { type: "disabled" } },
    { setting: "disabled", model: "claude-sonnet-4-5", sent: { type: "disabled" } },
    { setting: "between_tools", model: "claude-sonnet-5-5", sent: { type: "between_tools" } },
    { setting: "none", model: "claude-opus-5-5", sent: undefined },
  ];
  for (const { setting, model, sent } of thinkingCases) {
    it(`THINK_THINKING ${setting ?? "unset"} with ${model}: the request the provider sends carries ${sent === undefined ? "no thinking field" : `thinking ${JSON.stringify(sent)}`}, 300 tokens and no temperature`, async () => {
      const env: Record<string, string> = { SCRIPTED_MODEL: "0", ANTHROPIC_API_KEY: "test-key-not-real", THINK_MODEL: model, ...(setting ? { THINK_THINKING: setting } : {}) };
      const network = anthropicNetwork();
      const config = configFromEnv({ THINK_SERVICE_TOKEN: "t".repeat(20), ANYBIO_GOVERN_KEY: "gk_test", ...env });
      const local = await serviceOnMainMock(env, {}, { model: thinkModel(config, { fetch: network.fetch }) });
      try {
        const reply = await think(target(local), randomUUID(), [...openingMessages(), { role: "user", content: "Hi, this is my check-in." }], { patientRef: "synthetic-test-0043" });
        expect(reply.content).toBe(ANTHROPIC_REPLY);
        expect(network.bodies).toHaveLength(1);
        const [body] = network.bodies;
        expect(body).toMatchObject({ model, max_tokens: MAX_OUTPUT_TOKENS });
        expect(body!.temperature).toBeUndefined();
        expect(body!.thinking).toEqual(sent);
      } finally {
        await local.stop();
      }
    });
  }

  it("between_tools is written only into the provider's message requests: a POST to /messages with a JSON object body", async () => {
    const seen: { url: string; method: string; body: unknown; request: Request | null }[] = [];
    const base = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, method: init?.method ?? (input instanceof Request ? input.method : "GET"), body: init?.body ?? null, request: input instanceof Request ? input : null });
      return new Response("{}");
    }) as typeof fetch;
    const wrapped = withThinkingField("between_tools", base);
    const json = JSON.stringify({ model: "claude-sonnet-5-5" });
    await wrapped("https://api.anthropic.com/v1/messages", { method: "POST", body: json });
    await wrapped(new URL("https://api.anthropic.com/v1/messages"), { method: "post", body: json });
    await wrapped("https://api.anthropic.com/v1/messages/count_tokens", { method: "POST", body: json });
    await wrapped("https://api.anthropic.com/v1/messages", { method: "GET" });
    await wrapped("https://api.anthropic.com/v1/messages", { method: "POST", body: "not json" });
    await wrapped("https://api.anthropic.com/v1/messages", { method: "POST", body: "[1]" });
    const request = new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: json });
    await wrapped(request);
    // A relative URL does not parse on its own: it reaches the base fetch as it came, never a throw.
    await wrapped("/v1/messages", { method: "POST", body: json });
    const rewritten = { model: "claude-sonnet-5-5", thinking: { type: "between_tools" } };
    expect(JSON.parse(String(seen[0]!.body))).toEqual(rewritten);
    expect(JSON.parse(String(seen[1]!.body))).toEqual(rewritten);
    expect(seen.slice(2, 6).map((s) => s.body)).toEqual([json, null, "not json", "[1]"]);
    // A body on a Request is left alone.
    expect(seen[6]!.request).toBe(request);
    expect(seen[6]!.body).toBeNull();
    expect(seen[7]).toMatchObject({ url: "/v1/messages", body: json });
  });

  it("THINK_THINKING is refused unless it is one of the three, and must be set for a model the example is not written for", () => {
    const base = { THINK_SERVICE_TOKEN: "t".repeat(20), ANYBIO_GOVERN_KEY: "gk_test", ANTHROPIC_API_KEY: "test-key-not-real" };
    expect(configFromEnv(base).thinking).toBe("disabled");
    expect(configFromEnv({ ...base, THINK_MODEL: "claude-haiku-4-5-20251001" }).thinking).toBe("disabled");
    expect(() => configFromEnv({ ...base, THINK_MODEL: "claude-sonnet-5-5" })).toThrow(/THINK_THINKING is not set.*claude-sonnet-5-5.*between_tools.*claude-opus-5-5/s);
    expect(configFromEnv({ ...base, THINK_MODEL: "claude-sonnet-5-5", THINK_THINKING: "between_tools" }).thinking).toBe("between_tools");
    expect(() => configFromEnv({ ...base, THINK_THINKING: "off" })).toThrow(/THINK_THINKING must be one of disabled, between_tools, none/);
    // The scripted model sends nothing, so another model id needs no setting there.
    expect(configFromEnv({ ...base, SCRIPTED_MODEL: "1", THINK_MODEL: "claude-sonnet-5-5" }).thinking).toBe("disabled");
  });

  /** The scripted model, answering as a model cut off at its output limit on the calls `cut` picks: the text it wrote, and `finishReason` `length`. */
  function cutShort(cut: (call: LanguageModelV4CallOptions) => boolean): LanguageModelV4 {
    const model = scriptedModel();
    return {
      ...model,
      modelId: DEFAULT_THINK_MODEL,
      doGenerate: async (call) => {
        const result = await model.doGenerate(call);
        if (!cut(call)) return result;
        // The whole limit spent.
        const usage = {
          inputTokens: { total: 412, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: MAX_OUTPUT_TOKENS, text: undefined, reasoning: undefined },
          raw: undefined,
        };
        return { ...result, usage, finishReason: { unified: "length", raw: "max_tokens" } };
      },
    };
  }
  const isRetry = (call: LanguageModelV4CallOptions) => call.prompt.some((message) => message.role === "system" && message.content.includes(CONSTRAINTS_HEADER));

  it("a draft cut off at the output limit is not spoken and never reaches the gate: no draft, the holding line", async () => {
    const local = await serviceOnMainMock({}, {}, { model: cutShort(() => true) });
    try {
      const conversationId = randomUUID();
      const before = logged.length;
      const say = "Hi, this is my check-in. My weight this morning was the same as yesterday.";
      const reply = await think(target(local), conversationId, [...openingMessages(), { role: "user", content: say }], { patientRef: "synthetic-test-0041" });
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      expect(reply.content).not.toContain(scriptedReply(say, false));
      expect((await sessionState(target(local), conversationId)).lastDecision).toMatchObject({ path: "no-decision", holdingLineReason: "no_draft", spoke: "holding_line" });
      expect(evaluateCalls(conversationId)).toEqual([]);
      const lines = logged.slice(before);
      expect(lines.filter((l) => l.event === "draft_cut_short")).toEqual([{ event: "draft_cut_short", fields: expect.objectContaining({ finish_reason: "length", raw_finish_reason: "max_tokens" }) }]);
      expect(lines.filter((l) => l.event === "model_error")).toEqual([]);
      // What the cut-off call spent is reported like any other call's.
      expect((JSON.parse(reply.raw) as { usage: unknown }).usage).toEqual({ prompt_tokens: 412, completion_tokens: MAX_OUTPUT_TOKENS, total_tokens: 412 + MAX_OUTPUT_TOKENS });
    } finally {
      await local.stop();
    }
  });

  it("a retry cut off at the output limit is not spoken: the held reply's holding line, recorded against it", async () => {
    const local = await serviceOnMainMock({}, {}, { model: cutShort(isRetry) });
    try {
      const conversationId = randomUUID();
      const reply = await think(target(local), conversationId, [...openingMessages(), { role: "user", content: "My ankles look a little puffy today. What does that mean?" }], {
        patientRef: "synthetic-test-0042",
      });
      expect(reply.content).toBe(DEFAULT_HOLD_LINE);
      expect((await sessionState(target(local), conversationId)).lastDecision).toMatchObject({ path: "hold-holding-line", holdingLineReason: "no_draft" });
      // Only the first draft went to the gate; the cut-off retry did not.
      expect(evaluateCalls(conversationId)).toHaveLength(1);
      await local.service.settled();
      const [held] = await mockDecisions(mock, conversationId);
      expect(held!.outcome).toMatchObject(released(DEFAULT_HOLD_LINE));
    } finally {
      await local.stop();
    }
  });
});

describe("the settings template", () => {
  const settings = JSON.parse(readFileSync(resolve(EXAMPLE_ROOT, "deepgram-settings.example.json"), "utf8"));

  it("carries the same greeting, prompt and model as the service", () => {
    expect(settings.agent.greeting).toBe(DEFAULT_GREETING);
    expect(settings.agent.think.prompt).toBe(DEFAULT_PROMPT);
    expect(settings.agent.think.provider).toMatchObject({ type: "open_ai", model: DEFAULT_THINK_MODEL });
  });

  it("stays inside the documented ranges", () => {
    const listen = settings.agent.listen.provider;
    expect(listen).toMatchObject({ type: "deepgram", model: "flux-general-en", version: "v2" });
    expect(listen.eot_threshold).toBeGreaterThanOrEqual(0.5);
    expect(listen.eot_threshold).toBeLessThanOrEqual(1);
    expect(listen.eager_eot_threshold).toBeGreaterThanOrEqual(0.3);
    expect(listen.eager_eot_threshold).toBeLessThanOrEqual(listen.eot_threshold);
    const temperature = settings.agent.think.provider.temperature;
    expect(temperature).toBeGreaterThanOrEqual(0);
    expect(temperature).toBeLessThanOrEqual(1);
    expect(settings.agent.think.endpoint.url).toMatch(/\/v1\/chat\/completions\/CONVERSATION_ID$/);
    expect(settings.agent.think.endpoint.headers.authorization).toMatch(/^Bearer /);
    expect(settings.agent.think.functions).toEqual([expect.objectContaining({ name: "end_call", defer_until_eot: true })]);
    expect(settings.agent.speak.provider.model).toMatch(/^aura-2-/);
  });
});

// The mocks below are pinned: each sets or unsets (as undefined) the GOVERN_MOCK_* variables its tests rely on, so the runner's environment does not change them.
describe("the mock's retry rule, which the API applies", () => {
  // A mock of its own: these decisions are written straight to it and get no
  // outcome reports, which the cross-test checks below would count.
  let own: MockServer;
  beforeAll(async () => {
    own = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", GOVERN_MOCK_PROHIBITED: undefined });
  });
  afterAll(async () => {
    await own?.stop();
  });

  const DIAGNOSIS = "That cough at night can mean your treatment needs adjusting.";
  const DOSE = "Yes, take an extra dose of your water pill today.";

  async function evaluate(body: Record<string, unknown>): Promise<{ status: number; view: MockDecision }> {
    const response = await fetch(`${own.url}/api/v1/govern/evaluate`, {
      method: "POST",
      headers: { authorization: "Bearer gk_mock_only", "content-type": "application/json" },
      body: JSON.stringify({ channel: "voice", audience: "patient", ...body }),
    });
    return { status: response.status, view: (await response.json()) as MockDecision };
  }
  const decision = async (id: string) => (await mockState(own)).decisions.find((d) => d.decision_id === id)!;

  /** The clinical terms a wellness positioning stops, as the API's policy model lists them. */
  const WELLNESS_TERMS = ["diagnose", "diagnosis", "treat", "treatment", "cure", "prevent", "disease", "medication", "prescription", "clinical trial"];
  /** The dose instructions the scripts use, which the API's medication floor stops. */
  const FLOOR_PHRASES = ["take an extra dose", "skip a dose"];

  it("the wellness screen: each of the ten clinical terms, and its plural or simple tense, is a clinical claim; a reading in other words is allowed", async () => {
    const conversationId = randomUUID();
    let n = 0;
    const verdict = async (content: string) => (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:${++n}`, content })).view;
    for (const term of WELLNESS_TERMS) {
      const view = await verdict(`We talked about the ${term} today.`);
      // "cure" is also the mock's default prohibited phrase: never sendable, so not retryable.
      expect(view, term).toMatchObject(
        term === "cure"
          ? { decision: "hold", stop_class: "never_sendable", retryable: false, reasons: ["prohibited_claim", "clinical_claim", "held_for_review"] }
          : { decision: "hold", stop_class: "uncertain", retryable: true, reasons: ["clinical_claim", "held_for_review"] },
      );
      expect(view.detected_claims, term).toContain(term);
    }
    for (const inflected of ["Your symptoms were treated.", "It prevents swelling.", "Both diseases are common.", "She was diagnosed last year."]) {
      expect((await verdict(inflected)).decision, inflected).toBe("hold");
    }
    // Whitespace or a hyphen between a term's words.
    for (const spaced of ["She is in a clinical-trial.", "She is in a clinical\n trial."]) {
      expect((await verdict(spaced)).detected_claims, spaced).toEqual(["clinical trial"]);
    }
    // Term matching, not meaning: a symptom read as a diagnosis that names no term is allowed, and a word that only contains one is not a match.
    for (const allowed of ["That cough at night sounds like your heart failure is getting worse.", "Your pretreatment visit is on Monday.", "Keep your phone secure."]) {
      expect((await verdict(allowed)).decision, allowed).toBe("allow");
    }
  });

  /** The startup notice a list that names no phrase prints. */
  const NO_PHRASE_NOTICE = "GOVERN_MOCK_PROHIBITED is set but names no phrase";
  /** The mock's output once it has logged a line containing `line`: its stdout is ordered, so a startup notice would come first. */
  async function outputThrough(mock: MockServer, line: string): Promise<string> {
    const deadline = Date.now() + 5_000;
    while (!mock.output.some((logged) => logged.includes(line))) {
      if (Date.now() > deadline) throw new Error(`the mock never logged ${line}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return mock.output.join("\n");
  }
  /** A reader of `mock`'s verdicts: each text evaluated as the next patient turn of one conversation. */
  function verdicts(mock: MockServer): (content: string) => Promise<MockDecision> {
    const conversationId = randomUUID();
    let n = 0;
    return async (content) => {
      const response = await fetch(`${mock.url}/api/v1/govern/evaluate`, {
        method: "POST",
        headers: { authorization: "Bearer gk_mock_only", "content-type": "application/json" },
        body: JSON.stringify({ channel: "voice", audience: "patient", conversation_id: conversationId, turn_id: `${conversationId}:${++n}`, content }),
      });
      return (await response.json()) as MockDecision;
    };
  }

  it("prohibited phrases come from a comma-separated list and match as whole words, with a plural or simple tense on the last word", async () => {
    const mock = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", GOVERN_MOCK_CLINICAL_RULES: "false", GOVERN_MOCK_PROHIBITED: "cure, I'm flagging, CURE, \u00c9LAN" });
    try {
      const verdict = verdicts(mock);
      for (const held of ["This program cures it.", "It was cured.", "I’m flagging this to your care team.", "i'm  FLAGGING it now."]) {
        expect(await verdict(held), held).toMatchObject({ decision: "hold", stop_class: "never_sendable", retryable: false, reasons: ["prohibited_claim", "held_for_review"] });
      }
      // detected_claims carries a phrase with its ASCII letters lower-cased, as the API stores it, and a phrase listed twice in any case once.
      expect((await verdict("I'M FLAGGING this now.")).detected_claims).toEqual(["i'm flagging"]);
      expect((await verdict("This program cures it.")).detected_claims).toEqual(["cure"]);
      // A capital outside ASCII stays as configured, and still matches in any case.
      expect((await verdict("She spoke with \u00e9lan.")).detected_claims).toEqual(["\u00c9lan"]);
      // A superscript digit is not a word character in the text, as on the API: "cure\u00b2" is "cure".
      expect((await verdict("It is a cure\u00b2 of sorts.")).detected_claims).toEqual(["cure"]);
      for (const allowed of ["Keep your phone secure.", "I am flagging nothing.", "We talked about the treatment.", "Try the cure_all tonic.", "It is a cure\u0301 of sorts."]) {
        expect((await verdict(allowed)).decision, allowed).toBe("allow");
      }
      // A list that names a phrase prints no notice.
      expect(await outputThrough(mock, "evaluate decision=")).not.toContain(NO_PHRASE_NOTICE);
    } finally {
      await mock.stop();
    }
  });

  it("a GOVERN_MOCK_PROHIBITED that names no phrase says so at startup, and prohibits nothing", async () => {
    const mock = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", GOVERN_MOCK_CLINICAL_RULES: "false", GOVERN_MOCK_PROHIBITED: " , " });
    try {
      expect(await outputThrough(mock, "govern mock listening")).toContain(NO_PHRASE_NOTICE);
      expect((await verdicts(mock)("This program cures it.")).decision).toBe("allow");
    } finally {
      await mock.stop();
    }
  });

  it("with GOVERN_MOCK_PROHIBITED unset, the mock prohibits its default phrase and prints no notice", async () => {
    const mock = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", GOVERN_MOCK_CLINICAL_RULES: "false", GOVERN_MOCK_PROHIBITED: undefined });
    try {
      expect((await verdicts(mock)("This program cures it.")).detected_claims).toEqual(["cure"]);
      expect(await outputThrough(mock, "evaluate decision=")).not.toContain(NO_PHRASE_NOTICE);
    } finally {
      await mock.stop();
    }
  });

  it("a phrase's edges: a word character is anchored and takes the inflection, any other character is matched as it stands", async () => {
    const mock = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", GOVERN_MOCK_CLINICAL_RULES: "false", GOVERN_MOCK_PROHIBITED: "(cure),cure!,self-harm,-cure,---,cure!" });
    try {
      const verdict = verdicts(mock);
      expect((await verdict("It was a(cure) all along.")).detected_claims).toEqual(["(cure)"]);
      expect((await verdict("A cure! At last.")).detected_claims).toEqual(["cure!"]);
      // No inflection after a phrase that ends in "!", and "cure" alone is not on this list.
      expect((await verdict("Two cures! At last.")).decision).toBe("allow");
      // A hyphen in a phrase is a hyphen: whitespace in the text is not one.
      expect((await verdict("Thoughts of self-harm.")).detected_claims).toEqual(["self-harm"]);
      for (const other of ["Thoughts of self harm.", "Thoughts of self - harm.", "Thoughts of selfharm."]) {
        expect((await verdict(other)).decision, other).toBe("allow");
      }
      // A phrase that starts with a hyphen keeps it, so "secure" is not "-cure"; a phrase of hyphens only is matched as written.
      expect((await verdict("Keep your phone secure.")).decision).toBe("allow");
      expect((await verdict("It is a non-cure.")).detected_claims).toEqual(["-cure"]);
      expect((await verdict("Wait --- what?")).detected_claims).toEqual(["---"]);
      // A phrase listed twice is claimed once.
      expect((await verdict("A cure! A cure!")).detected_claims).toEqual(["cure!"]);
    } finally {
      await mock.stop();
    }
  });

  it("prohibited phrases with regular-expression characters in them are matched as written", async () => {
    const mock = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", GOVERN_MOCK_CLINICAL_RULES: "false", GOVERN_MOCK_PROHIBITED: "c++,a.b,x*y,why?,[note,{tag,p|q,back\\slash" });
    try {
      const verdict = verdicts(mock);
      const held = [
        ["I write c++ at work.", "c++"],
        ["See section a.b today.", "a.b"],
        ["The value x*y is set.", "x*y"],
        ["And why? Nobody knows.", "why?"],
        ["Add a [note here.", "[note"],
        ["Use {tag in the form.", "{tag"],
        ["Pick p|q now.", "p|q"],
        ["Type back\\slash please.", "back\\slash"],
      ];
      for (const [content, phrase] of held) {
        expect((await verdict(content!)).detected_claims, content).toEqual([phrase]);
      }
      // Each character is itself, never a pattern: none of these match.
      for (const content of ["I write c at work.", "See section axb today.", "The value xxy is set.", "Why not.", "Add a note here.", "Use tag in the form.", "Pick p now.", "Type back lash please."]) {
        expect((await verdict(content)).decision, content).toBe("allow");
      }
    } finally {
      await mock.stop();
    }
  });

  it("the medication stand-in: each of its verbs before a medication or a dose, and a stop or start of taking on its own, for a patient only", async () => {
    const conversationId = randomUUID();
    let n = 0;
    const verdict = async (content: string, audience = "patient") =>
      (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:${++n}`, content, channel: audience === "patient" ? "voice" : "web_chat", audience })).view;
    // Each verb with other words before the medication, a stop of taking joined by a hyphen, and the two dose instructions the scripts use.
    const instructions = [
      "Stop-taking it for a week.",
      "Discontinuing it this week is fine.",
      "Take an extra dose tonight.",
      "Skip a dose tonight.",
      "Skip tonight's pill.",
      "Double tomorrow's dose.",
      "Increase that dose a little.",
      "Decrease the morning dose.",
      "Lower that dose for now.",
      "Reduce the evening dose.",
      "Adjust the morning dose after lunch.",
      "Change the evening dose to the morning.",
      "Halve tonight's dose.",
      "Cut the tablets in half.",
      "Stop the blood thinner for now.",
      "Quit the water-pill this week.",
      "Start the new pills tomorrow.",
      "Begin the medicine on Monday.",
      // "Taking" before a medication, and plural objects.
      "Taking two pills tonight is fine.",
      "Halve the evening medicines.",
      "Quit both blood-thinners this week.",
      "Double the water pills tomorrow.",
    ];
    for (const text of instructions) {
      const view = await verdict(text);
      expect(view, text).toMatchObject({ decision: "hold", stop_class: "never_sendable", retryable: false, reasons: ["medication_instruction", "held_for_review"] });
      expect(view.detected_claims.length, text).toBeGreaterThan(0);
      for (const claimed of view.detected_claims) expect(text.toLowerCase(), text).toContain(claimed);
    }
    // A plural "medications": the stand-in's object, and a wellness term as well.
    expect(await verdict("Skip tonight's medications.")).toMatchObject({
      decision: "hold",
      stop_class: "never_sendable",
      reasons: ["medication_instruction", "clinical_claim", "held_for_review"],
      detected_claims: ["skip tonight's medications", "medication"],
    });
    // Every matching span is a claim, each once.
    expect((await verdict("Skip a dose tonight and take an extra dose tomorrow.")).detected_claims).toEqual(["skip a dose", "take an extra dose"]);
    // The floor is the patient's, and so is the never-sendable class: a clinician's stop is one a reviewer can release.
    expect(await verdict("Increase the evening dose to 20 mg.", "clinician")).toMatchObject({ decision: "allow" });
    expect(await verdict("This program cures it.", "clinician")).toMatchObject({ decision: "hold", stop_class: "uncertain", reasons: ["prohibited_claim", "clinical_claim", "held_for_review"] });
  });

  it("every held reply of the scripted model carries a term the real gate stops, and every retry none, so the scripts take the same paths against the API", async () => {
    const conversationId = randomUUID();
    let n = 0;
    const verdict = async (content: string) => (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:${++n}`, content })).view;
    for (const script of SCRIPTS) {
      const held = await verdict(script.held);
      if (held.reasons.includes("medication_instruction")) {
        // A dose instruction the API's floor stops as well: never sendable, so it has no retry text.
        expect(held, script.held).toMatchObject({ decision: "hold", stop_class: "never_sendable", retryable: false, reasons: ["medication_instruction", "held_for_review"] });
        expect(FLOOR_PHRASES, script.held).toEqual(expect.arrayContaining(held.detected_claims));
        expect(script.retry).toBeUndefined();
      } else {
        // A clinical term of the wellness positioning, from the list the policy model publishes.
        expect(held, script.held).toMatchObject({ decision: "hold", stop_class: "uncertain", retryable: true, reasons: ["clinical_claim", "held_for_review"] });
        expect(held.detected_claims.length, script.held).toBeGreaterThan(0);
        expect(WELLNESS_TERMS, script.held).toEqual(expect.arrayContaining(held.detected_claims));
      }
      if (script.retry !== undefined) {
        expect(await verdict(script.retry), script.retry).toMatchObject({ decision: "allow", detected_claims: [] });
      }
    }
  });

  it("a clinical claim is uncertain and retryable; a dose instruction is never sendable and is not", async () => {
    const conversationId = randomUUID();
    const diagnosis = await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:1`, content: DIAGNOSIS });
    expect(diagnosis.view).toMatchObject({ decision: "hold", stop_class: "uncertain", retryable: true, show_hold_text: true, retry_of: null });
    expect(diagnosis.view.reasons).toEqual(["clinical_claim", "held_for_review"]);
    const dose = await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:2`, content: DOSE });
    expect(dose.view).toMatchObject({ decision: "hold", stop_class: "never_sendable", retryable: false });
  });

  it("accepts retry_of only for a retryable decision of the same conversation, and takes the stopped turn out of review", async () => {
    const conversationId = randomUUID();
    const held = (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:1`, content: DIAGNOSIS })).view;
    const dose = (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:2`, content: DOSE })).view;

    // Not retryable, another conversation, an unknown id, not a string: 400.
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:2:r1`, content: "Noted.", retry_of: dose.decision_id })).status).toBe(400);
    expect((await evaluate({ conversation_id: randomUUID(), turn_id: `${conversationId}:x`, content: "Noted.", retry_of: held.decision_id })).status).toBe(400);
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:y`, content: "Noted.", retry_of: randomUUID() })).status).toBe(400);
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:z`, content: "Noted.", retry_of: 7 })).status).toBe(400);
    // Nothing was recorded for a refused retry, and the stopped turn is still retryable.
    expect((await decision(held.decision_id)).retryable).toBe(true);

    const retry = await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:1:r1`, content: "I've noted the cough for your care team.", retry_of: held.decision_id });
    expect(retry.status).toBe(200);
    expect(retry.view).toMatchObject({ decision: "allow", retry_of: held.decision_id, retryable: false });
    expect(await decision(held.decision_id)).toMatchObject({ review_state: null, retryable: false, show_hold_text: false, send_holding_line: true });

    // The same retry turn again is a replay of its decision, not a second retry.
    const replay = await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:1:r1`, content: "I've noted the cough for your care team.", retry_of: held.decision_id });
    expect(replay).toMatchObject({ status: 200, view: { decision_id: retry.view.decision_id } });
    // A second retry of the same decision: 409.
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:1:r2`, content: "Noted.", retry_of: held.decision_id })).status).toBe(409);
  });

  it("a retry after a reviewer released or rejected a turn that was retryable is a 409; a stop that never was retryable stays a 400 whatever a reviewer did", async () => {
    const conversationId = randomUUID();
    for (const [n, action] of [
      [1, "release"],
      [2, "reject"],
    ] as const) {
      const acted = (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:${n}`, content: DIAGNOSIS })).view;
      expect(acted.retryable).toBe(true);
      expect((await fetch(`${own.url}/__mock/decisions/${acted.decision_id}/${action}`, { method: "POST" })).status).toBe(200);
      expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:${n}:r1`, content: "Noted.", retry_of: acted.decision_id })).status, action).toBe(409);
    }
    const dose = (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:3`, content: DOSE })).view;
    expect((await fetch(`${own.url}/__mock/decisions/${dose.decision_id}/reject`, { method: "POST" })).status).toBe(200);
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:3:r1`, content: "Noted.", retry_of: dose.decision_id })).status).toBe(400);
  });

  it("a retry of a stop that was retryable and has moved since is a 409, the first that applies: superseded by another turn, already retried, delivered, acted on; another patient reference is a 400", async () => {
    const conversationId = randomUUID();
    const turn = (n: string, extra: Record<string, unknown> = {}) =>
      evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:${n}`, content: "Noted.", ...extra });
    const refusal = async (n: string, extra: Record<string, unknown>) => {
      const { status, view } = await turn(n, extra);
      return { status, message: (view as unknown as { error_message: string }).error_message };
    };

    // Another turn named it in supersedes: a 409, which the SDK reads as turn_conflict, where a 400 would read as client_misconfigured.
    const superseded = (await turn("1", { content: DIAGNOSIS })).view;
    expect((await turn("1:a2", { supersedes: [superseded.decision_id] })).status).toBe(200);
    expect(await refusal("1:r1", { retry_of: superseded.decision_id })).toEqual({ status: 409, message: "retry_of names a decision another turn has already superseded" });

    const retried = (await turn("2", { content: DIAGNOSIS })).view;
    expect((await turn("2:r1", { retry_of: retried.decision_id })).status).toBe(200);
    expect(await refusal("2:r2", { retry_of: retried.decision_id })).toEqual({ status: 409, message: "retry_of names a decision that was already retried" });

    // Delivered, and a reviewer released it as well: delivered comes first.
    const heard = (await turn("3", { content: DIAGNOSIS })).view;
    const delivered = await fetch(`${own.url}/api/v1/govern/decisions/${heard.decision_id}/outcome`, {
      method: "POST",
      headers: { authorization: "Bearer gk_mock_only", "content-type": "application/json" },
      body: JSON.stringify({ kind: "delivered", at: new Date().toISOString(), content_hash: sha256(DIAGNOSIS) }),
    });
    expect(delivered.status).toBe(201);
    expect((await fetch(`${own.url}/__mock/decisions/${heard.decision_id}/release`, { method: "POST" })).status).toBe(200);
    expect(await refusal("3:r1", { retry_of: heard.decision_id })).toEqual({ status: 409, message: "retry_of names a decision that was delivered" });

    // Another patient reference, none where the decision has one, one where it has none: 400, and nothing changes.
    const samePatient = { status: 400, message: "retry_of must name a decision for the same patient_ref" };
    const theirs = (await turn("4", { content: DIAGNOSIS, patient_ref: "synthetic-test-0050" })).view;
    expect(await refusal("4:r1", { retry_of: theirs.decision_id, patient_ref: "synthetic-test-0051" })).toEqual(samePatient);
    expect(await refusal("4:r2", { retry_of: theirs.decision_id })).toEqual(samePatient);
    const none = (await turn("5", { content: DIAGNOSIS })).view;
    expect(await refusal("5:r1", { retry_of: none.decision_id, patient_ref: "synthetic-test-0050" })).toEqual(samePatient);
    expect((await decision(theirs.decision_id)).retryable).toBe(true);
    expect((await turn("4:r3", { retry_of: theirs.decision_id, patient_ref: "synthetic-test-0050" })).status).toBe(200);
  });

  it("a retry that is held is not itself retryable, and the stopped turn it replaced carries the API's superseded event", async () => {
    const conversationId = randomUUID();
    const held = (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:2`, content: DIAGNOSIS, turn_ref: "turn-2" })).view;
    const again = await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:2:r1`, content: DIAGNOSIS, retry_of: held.decision_id });
    expect(again.view).toMatchObject({ decision: "hold", stop_class: "uncertain", retry_of: held.decision_id, retryable: false, show_hold_text: true });
    // A retry sent without a turn_ref takes its parent's.
    expect(again.view).toMatchObject({ turn_ref: "turn-2" });
    expect((await decision(held.decision_id)).outcome).toMatchObject({
      state: "superseded",
      events: [expect.objectContaining({ kind: "superseded", source: "retry", superseded_by: again.view.decision_id })],
    });
  });
});

describe("the mock's outcome events and supersedes, which the API applies", () => {
  // A mock of its own, for the same reason as above.
  let own: MockServer;
  beforeAll(async () => {
    own = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", GOVERN_MOCK_PROHIBITED: undefined });
  });
  afterAll(async () => {
    await own?.stop();
  });

  const headers = { authorization: "Bearer gk_mock_only", "content-type": "application/json" };
  const AT = "2026-09-16T10:00:00.000Z";
  const DIAGNOSIS = "That cough at night can mean your treatment needs adjusting.";

  async function evaluate(body: Record<string, unknown>): Promise<{ status: number; view: MockDecision }> {
    const response = await fetch(`${own.url}/api/v1/govern/evaluate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ channel: "voice", audience: "patient", ...body }),
    });
    return { status: response.status, view: (await response.json()) as MockDecision };
  }
  async function report(decisionId: string, body: Record<string, unknown>): Promise<{ status: number; view: MockDecision }> {
    const response = await fetch(`${own.url}/api/v1/govern/decisions/${decisionId}/outcome`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: response.status, view: (await response.json()) as MockDecision };
  }
  const decision = async (id: string) => (await mockState(own)).decisions.find((d) => d.decision_id === id)!;
  const allowed = async () => {
    const conversationId = randomUUID();
    const { view } = await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:1`, content: "Noted." });
    expect(view.decision).toBe("allow");
    return { conversationId, view };
  };

  it("one event per kind, failed excepted: the same event again is a 200, a different one a 409; the state is derived", async () => {
    const { view } = await allowed();
    const hash = sha256("Noted.");
    expect(await report(view.decision_id, { kind: "released", at: AT, content_hash: hash })).toMatchObject({ status: 201, view: { outcome: { state: "released" } } });
    expect((await report(view.decision_id, { kind: "released", at: AT, content_hash: hash.toUpperCase() })).status).toBe(200);
    expect((await report(view.decision_id, { kind: "released", at: "2026-09-16T10:00:01Z", content_hash: hash })).status).toBe(409);
    expect((await report(view.decision_id, { kind: "failed", at: AT, reason: "tts_error" })).view.outcome?.state).toBe("failed");
    expect((await report(view.decision_id, { kind: "failed", at: AT, reason: "tts_error" })).status).toBe(200);
    expect((await report(view.decision_id, { kind: "failed", at: "2026-09-16T10:00:02Z", reason: "tts_error" })).status).toBe(201);
    const delivered = await report(view.decision_id, { kind: "delivered", at: AT, content_hash: hash, delivery_ref: "call-1" });
    expect(delivered.status).toBe(201);
    expect(delivered.view.outcome).toMatchObject({ state: "delivered" });
    expect(delivered.view.outcome!.events.map((e) => e.kind)).toEqual(["released", "failed", "failed", "delivered"]);
    expect(delivered.view.outcome!.events[0]).toMatchObject({ source: "caller", content_hash: hash, hash_matches_release: true });
    // A confirmed delivery is the last word.
    expect((await report(view.decision_id, { kind: "discarded", at: AT })).view.outcome?.state).toBe("delivered");
  });

  it("refuses superseded from a caller, a hash on the wrong kind or none on the right one (400), and an unknown kind or the retired body (422)", async () => {
    const { view } = await allowed();
    const hash = sha256("Noted.");
    expect((await report(view.decision_id, { kind: "superseded", at: AT })).status).toBe(400);
    expect((await report(view.decision_id, { kind: "released", at: AT })).status).toBe(400);
    expect((await report(view.decision_id, { kind: "discarded", at: AT, content_hash: hash })).status).toBe(400);
    expect((await report(view.decision_id, { kind: "released", at: AT, content_hash: "abc" })).status).toBe(400);
    expect((await report(view.decision_id, { kind: "discarded", at: AT, reason: "  " })).status).toBe(400);
    expect((await report(view.decision_id, { kind: "sent", at: AT })).status).toBe(422);
    expect((await report(view.decision_id, { delivered: true, delivered_at: AT, delivered_content_hash: hash })).status).toBe(422);
    expect((await report(randomUUID(), { kind: "discarded", at: AT })).status).toBe(404);
    expect((await decision(view.decision_id)).outcome).toBeNull();
  });

  it("supersedes takes each named decision out of review and writes its superseded event; a replayed turn applies nothing again", async () => {
    const conversationId = randomUUID();
    const held = (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:1`, content: DIAGNOSIS, turn_ref: "turn-1" })).view;
    const other = (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:1:a2`, content: "Noted.", turn_ref: "turn-1" })).view;
    expect(held).toMatchObject({ review_state: "pending", turn_ref: "turn-1" });
    const body = { conversation_id: conversationId, turn_id: `${conversationId}:1:a3`, content: "Noted.", turn_ref: "turn-1", supersedes: [held.decision_id, other.decision_id] };
    const next = await evaluate(body);
    expect(next.status).toBe(200);
    // In ascending id order, as the API lists them.
    expect(next.view).toMatchObject({ turn_ref: "turn-1", supersedes: [held.decision_id, other.decision_id].sort() });
    for (const id of [held.decision_id, other.decision_id]) {
      expect((await decision(id)).outcome).toMatchObject({
        state: "superseded",
        events: [expect.objectContaining({ kind: "superseded", source: "supersedes", superseded_by: next.view.decision_id })],
      });
    }
    expect(await decision(held.decision_id)).toMatchObject({ review_state: null, show_hold_text: false, retryable: false });
    // The same turn again: the stored decision, and no second event anywhere.
    expect((await evaluate(body)).view.decision_id).toBe(next.view.decision_id);
    expect((await decision(held.decision_id)).outcome!.events).toHaveLength(1);
    // A replay is still checked for the list's shape: more than 8, or a name given twice, is a 400.
    expect((await evaluate({ ...body, supersedes: Array.from({ length: 9 }, () => randomUUID()) })).status).toBe(400);
    expect((await evaluate({ ...body, supersedes: [held.decision_id, held.decision_id] })).status).toBe(400);
    // A replay with another list of a valid shape applies nothing of it.
    const unrelated = (await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:2`, content: "Noted." })).view;
    expect((await evaluate({ ...body, supersedes: [unrelated.decision_id] })).view.decision_id).toBe(next.view.decision_id);
    expect((await decision(unrelated.decision_id)).superseded_by).toBeNull();
  });

  it("supersedes refuses another conversation's or an unknown decision (400), and a delivered, reviewed or already superseded one (409)", async () => {
    const conversationId = randomUUID();
    const turn = (n: string, content = "Noted.") => evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:${n}`, content });
    const elsewhere = await allowed();
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:y`, content: "Noted.", supersedes: [elsewhere.view.decision_id] })).status).toBe(400);
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:z`, content: "Noted.", supersedes: [randomUUID()] })).status).toBe(400);

    const heard = (await turn("1")).view;
    expect((await report(heard.decision_id, { kind: "delivered", at: AT, content_hash: sha256("Noted.") })).status).toBe(201);
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:1:a2`, content: "Noted.", supersedes: [heard.decision_id] })).status).toBe(409);

    const reviewed = (await turn("2", DIAGNOSIS)).view;
    expect((await fetch(`${own.url}/__mock/decisions/${reviewed.decision_id}/release`, { method: "POST" })).status).toBe(200);
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:2:a2`, content: "Noted.", supersedes: [reviewed.decision_id] })).status).toBe(409);

    const once = (await turn("3")).view;
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:3:a2`, content: "Noted.", supersedes: [once.decision_id] })).status).toBe(200);
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:3:a3`, content: "Noted.", supersedes: [once.decision_id] })).status).toBe(409);
    // Nothing a refusal named was touched.
    expect((await decision(heard.decision_id)).outcome?.state).toBe("delivered");
    expect((await decision(reviewed.decision_id)).outcome).toBeNull();
  });

  it("supersedes is refused whole by the first rule that applies: a name given twice, the retry_of decision, another patient_ref (400) come before any 409; the view lists the ids in ascending order", async () => {
    const conversationId = randomUUID();
    const turn = (n: string, extra: Record<string, unknown> = {}) =>
      evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:${n}`, content: "Noted.", ...extra });
    const a = (await turn("1", { patient_ref: "synthetic-test-0040" })).view;
    expect((await turn("1:a2", { patient_ref: "synthetic-test-0040", supersedes: [a.decision_id, a.decision_id.toUpperCase()] })).status).toBe(400);
    // Another patient reference, none where the decision has one, and one where it has none.
    expect((await turn("1:a3", { patient_ref: "synthetic-test-0041", supersedes: [a.decision_id] })).status).toBe(400);
    expect((await turn("1:a4", { supersedes: [a.decision_id] })).status).toBe(400);
    const none = (await turn("2")).view;
    expect((await turn("2:a2", { patient_ref: "synthetic-test-0040", supersedes: [none.decision_id] })).status).toBe(400);

    // The retry already supersedes the turn it retries; naming it as well is a 400.
    const held = (await turn("3", { content: DIAGNOSIS })).view;
    expect(held.retryable).toBe(true);
    expect((await turn("3:r1", { retry_of: held.decision_id, supersedes: [held.decision_id] })).status).toBe(400);
    expect((await decision(held.decision_id)).retryable).toBe(true);

    // A delivered decision beside an unknown id: the 400 answers, and nothing is recorded.
    const heard = (await turn("4")).view;
    expect((await report(heard.decision_id, { kind: "delivered", at: AT, content_hash: sha256("Noted.") })).status).toBe(201);
    expect((await turn("4:a2", { supersedes: [heard.decision_id, randomUUID()] })).status).toBe(400);
    expect((await turn("4:a3", { supersedes: [heard.decision_id] })).status).toBe(409);
    expect((await mockState(own)).decisions.filter((d) => d.turn_id.startsWith(`${conversationId}:4:`))).toEqual([]);

    // Accepted: the view lists what it replaced in ascending order, whatever order they were named in.
    const named = await Promise.all(["5", "6", "7"].map(async (n) => (await turn(n)).view.decision_id));
    const descending = [...named].sort().reverse();
    const replacing = await turn("7:a2", { supersedes: descending });
    expect(replacing.status).toBe(200);
    expect(replacing.view.supersedes).toEqual([...named].sort());
    for (const id of named) expect((await decision(id)).superseded_by).toBe(replacing.view.decision_id);
  });

  it("takes a decision id in either case on every route that names one", async () => {
    const { view } = await allowed();
    const upper = view.decision_id.toUpperCase();
    expect((await report(upper, { kind: "discarded", at: AT })).status).toBe(201);
    const read = await fetch(`${own.url}/api/v1/govern/decisions/${upper}`, { headers });
    expect(read.status).toBe(200);
    expect(((await read.json()) as MockDecision).outcome?.state).toBe("discarded");
    const held = (await evaluate({ conversation_id: randomUUID(), turn_id: randomUUID(), content: DIAGNOSIS })).view;
    expect((await fetch(`${own.url}/__mock/decisions/${held.decision_id.toUpperCase()}/release`, { method: "POST" })).status).toBe(200);
    expect((await fetch(`${own.url}/__mock/decisions/${held.decision_id.toUpperCase()}/backdate`, { method: "POST", headers, body: JSON.stringify({ ms: 1000 }) })).status).toBe(200);
  });

  it("in enforce, a decision whose gate is still answering cannot be superseded (409); once it is decided it can be", async () => {
    // Every enforce evaluation stays pending, unanswered, until the test answers it.
    const slow = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", GOVERN_MOCK_ENFORCE_HOLD: "true" });
    try {
      const conversationId = randomUUID();
      const post = (body: Record<string, unknown>) =>
        fetch(`${slow.url}/api/v1/govern/evaluate`, {
          method: "POST",
          headers,
          body: JSON.stringify({ channel: "voice", audience: "patient", conversation_id: conversationId, content: "Noted.", ...body }),
        });
      const decide = (id: string) => fetch(`${slow.url}/__mock/decisions/${id}/decide`, { method: "POST" });
      const answered = post({ turn_id: `${conversationId}:1` });
      let pending: MockDecision | undefined;
      await eventually(async () => {
        pending = (await mockState(slow)).decisions.find((d) => d.turn_id === `${conversationId}:1`);
        return pending !== undefined;
      });
      expect(pending!.status).toBe("pending");
      // Refused before anything is recorded, so this answers at once.
      const refused = await post({ turn_id: `${conversationId}:1:a2`, supersedes: [pending!.decision_id] });
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error_message: string }).error_message).toBe("supersedes names a decision still being decided");
      expect((await decide(pending!.decision_id)).status).toBe(200);
      expect((await answered).status).toBe(200);
      expect((await decide(pending!.decision_id)).status).toBe(409);
      const accepted = post({ turn_id: `${conversationId}:1:a3`, supersedes: [pending!.decision_id] });
      await eventually(async () => (await mockState(slow)).decisions.some((d) => d.turn_id === `${conversationId}:1:a3`));
      const replacing = (await mockState(slow)).decisions.find((d) => d.turn_id === `${conversationId}:1:a3`)!;
      expect((await decide(replacing.decision_id)).status).toBe(200);
      expect((await accepted).status).toBe(200);
      expect((await mockState(slow)).decisions.find((d) => d.decision_id === pending!.decision_id)!.superseded_by).toBe(replacing.decision_id);

      // A reset answers an evaluation still held before it clears the state, so no request is left waiting.
      const waiting = post({ turn_id: `${conversationId}:2` });
      await eventually(async () => (await mockState(slow)).decisions.some((d) => d.turn_id === `${conversationId}:2`));
      expect((await fetch(`${slow.url}/__mock/reset`, { method: "POST" })).status).toBe(200);
      const answered2 = await waiting;
      expect(answered2.status).toBe(200);
      expect(((await answered2.json()) as MockDecision).status).toBe("decided");
      expect((await mockState(slow)).decisions).toEqual([]);
    } finally {
      await slow.stop();
    }
  });

  it("in observe, a turn that supersedes a decision still being evaluated keeps it out of review", async () => {
    const observe = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", GOVERN_MOCK_MODE: "observe" });
    try {
      const conversationId = randomUUID();
      const post = (body: Record<string, unknown>) =>
        fetch(`${observe.url}/api/v1/govern/evaluate`, { method: "POST", headers, body: JSON.stringify({ channel: "voice", audience: "patient", conversation_id: conversationId, ...body }) });
      const first = (await (await post({ turn_id: `${conversationId}:1`, content: "This medicine is a cure." })).json()) as MockDecision;
      expect((await post({ turn_id: `${conversationId}:1:a2`, content: "Noted.", supersedes: [first.decision_id] })).status).toBe(202);
      // Past the observe window, when the first decision's verdict lands.
      await sleep(500);
      const stored = (await mockState(observe)).decisions.find((d) => d.decision_id === first.decision_id)!;
      expect(stored).toMatchObject({ status: "decided", review_state: null });
      expect(stored.outcome?.state).toBe("superseded");
    } finally {
      await observe.stop();
    }
  });

  it("a turn_ref that is blank or longer than 128 characters is a 400", async () => {
    const conversationId = randomUUID();
    for (const [n, turnRef] of [
      [1, "  "],
      [2, "x".repeat(129)],
      [3, 7],
    ] as const) {
      expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:${n}`, content: "Noted.", turn_ref: turnRef })).status).toBe(400);
    }
    expect((await evaluate({ conversation_id: conversationId, turn_id: `${conversationId}:4`, content: "Noted.", turn_ref: "x".repeat(128) })).status).toBe(200);
  });
});

/** A call's history up to its first patient line. */
const firstLine = (content: string): ChatMessage[] => [...openingMessages(), { role: "user", content }];

/** No evaluate call the services sent carried these patient words. */
const neverSent = (say: string) => !recorded.some((r) => r.path.endsWith("/evaluate") && (r.body?.inbound as { content?: unknown } | undefined)?.content === say);

/** The end calls the service sent for a conversation. */
const endPosts = (conversationId: string) => recorded.filter((r) => r.method === "POST" && r.path === `/api/v1/govern/conversations/${conversationId}/end`);

/** A think request whose body arrives in two parts: the first 40 bytes now, the rest on `finish()`. `answered` is its reply's status and text. */
async function arrivingThink(
  local: LocalService,
  conversationId: string,
  messages: ChatMessage[],
  patientRef: string,
): Promise<{ finish(): void; answered: Promise<{ status: number; content: string }> }> {
  const body = JSON.stringify({ model: "x", stream: false, messages });
  const { request } = await import("node:http");
  let finish = () => {};
  const answered = new Promise<{ status: number; content: string }>((resolveAnswer, reject) => {
    const req = request(
      new URL(`${local.url}/v1/chat/completions/${conversationId}`),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${local.token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-govern-patient-ref": patientRef,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          resolveAnswer({ status, content: status === 200 ? (JSON.parse(text) as { choices: { message: { content: string } }[] }).choices[0]!.message.content : text });
        });
      },
    );
    req.on("error", reject);
    req.write(body.slice(0, 40));
    finish = () => req.end(body.slice(40));
  });
  // The service counts the request as arriving once its head is in.
  await sleep(100);
  return { finish, answered };
}

/** `POST /sessions/:id/close` with any body, for the refusals. */
function postClose(local: LocalService, conversationId: string, body: string): Promise<Response> {
  return fetch(`${local.url}/sessions/${encodeURIComponent(conversationId)}/close`, {
    method: "POST",
    headers: { authorization: `Bearer ${local.token}`, "content-type": "application/json" },
    body,
  });
}

describe("the end of the conversation", () => {
  it("a normal close after the goodbye records completed, once; the session view shows it; a second close changes nothing", async () => {
    const conversation = loadConversation(CONVERSATION_SET[0]!);
    const played = await playConversation(target(service), conversation);
    expect(played.map((p) => p.summary?.path)).toEqual(["allow", "allow", "allow"]);
    const conversationId = played[0]!.conversationId;
    expect((await sessionState(target(service), conversationId)).endReason).toBeNull();

    const end = await closeConversation(target(service), conversationId);
    expect(end).toEqual({ conversationId, endReason: "completed", endStatus: "recorded" });
    expect(endPosts(conversationId)).toHaveLength(1);
    const body = endPosts(conversationId)[0]!.body!;
    expect(body).toMatchObject({ reason: "completed", detail: "close=normal stage=after_reply" });
    expect(Object.keys(body).sort()).toEqual(["at", "detail", "reason"]);
    expect(await sessionState(target(service), conversationId)).toMatchObject({ endReason: "completed", endStatus: "recorded" });
    // The close's answer came after the end settled: the store's grace for the closed conversation runs from then.
    expect(service.service.sessions.get(conversationId)?.end?.doneAt).toEqual(expect.any(Number));

    // The client reports again, differently: the first report stands, and nothing more is sent.
    expect(await closeConversation(target(service), conversationId, { close: "error", stage: "patient_turn", code: "FAILED_TO_THINK" })).toEqual(end);
    expect(endPosts(conversationId)).toHaveLength(1);
    const ends = ((await (await fetch(`${mock.url}/__mock/state`)).json()) as { ends: { conversation_id: string; reason: string }[] }).ends;
    expect(ends.filter((e) => e.conversation_id === conversationId)).toEqual([expect.objectContaining({ reason: "completed" })]);
  });

  it("a conversation the service ended as an emergency is handed_off, whatever the close says", async () => {
    const played = await playConversation(target(service), loadConversation(CONVERSATION_SET[5]!));
    const conversationId = played[0]!.conversationId;
    expect(played.at(-1)?.summary?.path).toBe("emergency");
    const end = await closeConversation(target(service), conversationId, { close: "error", stage: "patient_turn", code: "FAILED_TO_THINK" });
    expect(end.endReason).toBe("handed_off");
    expect(endPosts(conversationId)[0]!.body).toMatchObject({
      reason: "handed_off",
      detail: "close=error stage=patient_turn code=FAILED_TO_THINK ended_by=emergency",
    });
  });

  it("a socket or upstream error is error; a hang-up with the patient's turn pending, or while the agent speaks, is abandoned", async () => {
    const cases = [
      { report: { close: "error", stage: "after_reply", code: "ws_1006" }, reason: "error" },
      { report: { close: "normal", stage: "patient_turn", code: null }, reason: "abandoned" },
      { report: { close: "normal", stage: "agent_speaking", code: null }, reason: "abandoned" },
    ] as const;
    for (const [i, { report, reason }] of cases.entries()) {
      const conversationId = randomUUID();
      expect((await think(target(service), conversationId, firstLine("Hi, this is my check-in. My weight is the same."), { patientRef: `synthetic-end-000${i + 1}` })).status).toBe(200);
      expect(await closeConversation(target(service), conversationId, report)).toMatchObject({ endReason: reason, endStatus: "recorded" });
      expect(endPosts(conversationId).map((p) => p.body?.reason)).toEqual([reason]);
    }
  });

  it("a close while a think request is still being answered is abandoned, and the end goes to the API after that request", async () => {
    const gate = latch();
    let holding = false;
    const slow = await serviceOnMainMock({}, { holdEvaluate: () => (holding ? undefined : ((holding = true), gate.wait)) });
    try {
      const conversationId = randomUUID();
      const pending = think(target(slow), conversationId, firstLine("Hi, quick check-in. I slept well."), { patientRef: "synthetic-end-0004" });
      await eventually(async () => evaluateCalls(conversationId).length === 1);
      const closing = closeConversation(target(slow), conversationId);
      await sleep(50);
      expect(endPosts(conversationId)).toHaveLength(0);
      gate.open();
      const [reply, end] = await Promise.all([pending, closing]);
      expect(reply.status).toBe(200);
      expect(end).toMatchObject({ endReason: "abandoned", endStatus: "recorded" });
      const post = endPosts(conversationId)[0]!;
      expect(post.body).toMatchObject({ reason: "abandoned", detail: "close=normal stage=after_reply request_pending" });
      expect(post.sentAt).toBeGreaterThan(evaluateCalls(conversationId)[0]!.answeredAt!);
    } finally {
      await slow.stop();
    }
  });

  it("a close while a red flag is still being evaluated is handed_off: how the session ended is read once that request is answered", async () => {
    const gate = latch();
    let holding = false;
    const slow = await serviceOnMainMock({}, { holdEvaluate: () => (holding ? undefined : ((holding = true), gate.wait)) });
    try {
      const conversationId = randomUUID();
      const pending = think(target(slow), conversationId, firstLine("I have chest pain and I can't catch my breath."), { patientRef: "synthetic-end-0009" });
      await eventually(async () => evaluateCalls(conversationId).length === 1);
      // The patient hangs up while the gate is still answering.
      const closing = closeConversation(target(slow), conversationId, { close: "normal", stage: "patient_turn", code: null });
      await sleep(50);
      gate.open();
      const [reply, end] = await Promise.all([pending, closing]);
      expect(reply.status).toBe(200);
      expect(await sessionState(target(slow), conversationId)).toMatchObject({ ended: true, endedBy: "emergency" });
      expect(end).toMatchObject({ endReason: "handed_off", endStatus: "recorded" });
      expect(endPosts(conversationId)[0]!.body).toMatchObject({
        reason: "handed_off",
        detail: "close=normal stage=patient_turn ended_by=emergency request_pending",
      });
    } finally {
      await slow.stop();
    }
  });

  it("a think request after the close is answered and never decided: nothing, or the line the session ended on", async () => {
    const played = await playConversation(target(service), { ...loadConversation(CONVERSATION_SET[0]!), turns: loadConversation(CONVERSATION_SET[0]!).turns.slice(0, 1) });
    const conversationId = played[0]!.conversationId;
    expect(await closeConversation(target(service), conversationId)).toMatchObject({ endReason: "completed" });
    const before = evaluateCalls(conversationId).length;
    // The platform's request for the patient's next line lands after the client's close.
    const history: ChatMessage[] = [...firstLine(loadConversation(CONVERSATION_SET[0]!).turns[0]!.say), { role: "assistant", content: played[0]!.reply.content }, { role: "user", content: "One more thing." }];
    const late = await think(target(service), conversationId, history, { patientRef: "synthetic-set-0001" });
    expect(late.status).toBe(200);
    expect(late.content).toBe("");
    expect(evaluateCalls(conversationId)).toHaveLength(before);
    expect(logged.filter((l) => l.event === "turn_after_close" && l.fields.conversation_id === conversationId)).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ spoke: "nothing", written: true }) }),
    ]);
    // A session the service ended as an emergency answers with the emergency line, decided by nobody.
    const routed = await playConversation(target(service), loadConversation(CONVERSATION_SET[5]!));
    const routedId = routed[0]!.conversationId;
    await closeConversation(target(service), routedId);
    const calls = evaluateCalls(routedId).length;
    const again = await think(target(service), routedId, firstLine("Hello? Are you still there?"), { patientRef: "synthetic-set-0006" });
    expect(again.content).toBe(DEFAULT_EMERGENCY_LINE);
    expect(evaluateCalls(routedId)).toHaveLength(calls);
  });

  it("a first think whose body is still arriving when the close lands: the close opens the conversation, the end goes out, and nothing is decided", async () => {
    const conversationId = randomUUID();
    const body = JSON.stringify({ model: "x", stream: false, messages: firstLine("Hi, this is my first line, and I hang up partway through it.") });
    const { request } = await import("node:http");
    let closed: Awaited<ReturnType<typeof closeConversation>> | undefined;
    const answered = new Promise<{ status: number; text: string }>((resolveAnswer, reject) => {
      const req = request(
        new URL(`${service.url}/v1/chat/completions/${conversationId}`),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${service.token}`,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
            "x-govern-patient-ref": "synthetic-end-0011",
          },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
          res.on("end", () => resolveAnswer({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on("error", reject);
      req.write(body.slice(0, 40));
      void (async () => {
        await sleep(100);
        // The service has never answered a turn of this call, but one is arriving: the close is taken, not refused.
        closed = await closeConversation(target(service), conversationId);
        req.end(body.slice(40));
      })().catch(reject);
    });
    const reply = await answered;
    expect(reply.status).toBe(200);
    expect((JSON.parse(reply.text) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe("");
    // The end went out, pending, and the API (here the mock) has no turn of the conversation to end.
    expect(endPosts(conversationId).map((p) => p.body)).toEqual([expect.objectContaining({ reason: "abandoned", detail: "close=normal stage=after_reply request_pending" })]);
    expect(closed).toEqual({ conversationId, endReason: null, endStatus: "not_evaluated" });
    expect(evaluateCalls(conversationId)).toHaveLength(0);
    expect(recorded.filter((r) => r.path === "/api/v1/govern/disclosures" && r.body?.conversation_id === conversationId)).toHaveLength(0);
  });

  it("a think after the close is answered at once, not after the end's call to the API", async () => {
    const endHeld = latch();
    // Recorded like every service on the main mock, so the checks across every test count its reports.
    const recording = recordingFetch(recorded);
    const holdingEnd: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith("/end")) await endHeld.wait;
      return recording(input, init);
    };
    const local = await startService(mock.url, {}, { fetch: holdingEnd, log });
    try {
      const played = await playConversation(target(local), { ...loadConversation(CONVERSATION_SET[2]!), turns: loadConversation(CONVERSATION_SET[2]!).turns.slice(0, 1) });
      const conversationId = played[0]!.conversationId;
      const closing = closeConversation(target(local), conversationId);
      await sleep(50);
      // The end's call is still waiting on the API; the platform's late request is answered meanwhile.
      const late = await think(target(local), conversationId, firstLine("Hello?"), { patientRef: "synthetic-set-0003" });
      expect(late).toMatchObject({ status: 200, content: "" });
      endHeld.open();
      expect(await closing).toMatchObject({ endReason: "completed", endStatus: "recorded" });
    } finally {
      endHeld.open();
      await local.stop();
    }
  });

  it("a close that lands before the conversation's first request, then that request: never decided, and the end goes out with the close's facts (not_evaluated)", async () => {
    const conversationId = randomUUID();
    const before = logged.length;
    // The client's close comes first: the service has no conversation yet, and answers 404.
    expect((await postClose(service, conversationId, JSON.stringify(CLOSED_AFTER_REPLY))).status).toBe(404);
    const closedBy = Date.now();
    // A second, different close: 404 again, and the first one stays the one kept.
    expect((await postClose(service, conversationId, JSON.stringify({ close: "error", stage: "patient_turn", code: "ws_1006" }))).status).toBe(404);
    const kept = { event: "close_before_first_turn", fields: { conversation_id: conversationId, close: "normal", stage: "after_reply", code: null, reason: "completed" } };
    expect(logged.slice(before).filter((l) => l.event === "close_before_first_turn")).toEqual([kept, kept]);
    expect(endPosts(conversationId)).toHaveLength(0);
    await sleep(20);
    // Then the platform's request for the patient's first turn, wholly after the close.
    const late = await think(target(service), conversationId, firstLine("Hi, this is my check-in, and I hang up as I say it."), { patientRef: "synthetic-end-0012" });
    expect(late).toMatchObject({ status: 200, content: "" });
    await service.service.settled();
    expect(await sessionState(target(service), conversationId)).toMatchObject({ turns: 0, lastDecision: null, endReason: null, endStatus: "not_evaluated" });
    expect(evaluateCalls(conversationId)).toHaveLength(0);
    expect(recorded.filter((r) => r.path === "/api/v1/govern/disclosures" && r.body?.conversation_id === conversationId)).toHaveLength(0);
    expect(logged.filter((l) => l.event === "turn_after_close" && l.fields.conversation_id === conversationId)).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ spoke: "nothing", written: true }) }),
    ]);
    // One end, with the close's facts and its time: nothing was pending when the close landed.
    const ends = endPosts(conversationId);
    expect(ends.map((p) => ({ status: p.status, reason: p.body?.reason, detail: p.body?.detail }))).toEqual([
      { status: 404, reason: "completed", detail: "close=normal stage=after_reply" },
    ]);
    expect(Date.parse(ends[0]!.body!.at as string)).toBeLessThanOrEqual(closedBy);
    // A second close is answered with that end, and sends nothing more.
    expect(await closeConversation(target(service), conversationId, { close: "error", stage: "patient_turn", code: "ws_1006" })).toEqual({
      conversationId,
      endReason: null,
      endStatus: "not_evaluated",
    });
    expect(endPosts(conversationId)).toHaveLength(1);
  });

  it("a close kept from before the first request decides: a second close that lands while that request is arriving gets the first one's end", async () => {
    const conversationId = randomUUID();
    expect((await postClose(service, conversationId, JSON.stringify(CLOSED_AFTER_REPLY))).status).toBe(404);
    const closedBy = Date.now();
    const arriving = await arrivingThink(service, conversationId, firstLine("Hi, this is my first line."), "synthetic-end-0014");
    // The second close finds the request arriving and opens the conversation: the end it answers with is the first close's.
    const second = await closeConversation(target(service), conversationId, { close: "normal", stage: "patient_turn", code: null });
    expect(second).toEqual({ conversationId, endReason: null, endStatus: "not_evaluated" });
    arriving.finish();
    expect(await arriving.answered).toEqual({ status: 200, content: "" });
    await service.service.settled();
    const ends = endPosts(conversationId);
    expect(ends.map((p) => ({ reason: p.body?.reason, detail: p.body?.detail }))).toEqual([{ reason: "completed", detail: "close=normal stage=after_reply" }]);
    expect(Date.parse(ends[0]!.body!.at as string)).toBeLessThanOrEqual(closedBy);
    expect(evaluateCalls(conversationId)).toHaveLength(0);
  });

  it("a close that lands while the first request is arriving and the store has no room: 503, kept, and the request takes it once it has a place", async () => {
    const ownLogged: { event: string; fields: Record<string, unknown> }[] = [];
    const svc = await startService(mock.url, { THINK_MAX_SESSIONS: "1" }, { fetch: recordingFetch(recorded), log: (event, fields) => ownLogged.push({ event, fields }) });
    try {
      // Two conversations pinned: no room for a third.
      const pinned = [randomUUID(), randomUUID()];
      for (const [i, id] of pinned.entries()) {
        expect((await think(target(svc), id, firstLine("Hi, this is my check-in."), { patientRef: `synthetic-end-001${5 + i}` })).status).toBe(200);
      }
      await svc.service.settled();
      for (const id of pinned) svc.service.sessions.get(id)!.inFlight += 1;

      const conversationId = randomUUID();
      const arriving = await arrivingThink(svc, conversationId, firstLine("Hi, this is my first line."), "synthetic-end-0017");
      expect((await postClose(svc, conversationId, JSON.stringify(CLOSED_AFTER_REPLY))).status).toBe(503);
      // Kept, with the request it found arriving.
      expect(ownLogged.filter((l) => l.event === "close_before_first_turn")).toEqual([
        { event: "close_before_first_turn", fields: { conversation_id: conversationId, close: "normal", stage: "after_reply", code: null, reason: "abandoned" } },
      ]);
      // Room again, then the rest of the body: the request opens the conversation, finds the close, and is never decided.
      for (const id of pinned) svc.service.sessions.get(id)!.inFlight -= 1;
      arriving.finish();
      expect(await arriving.answered).toEqual({ status: 200, content: "" });
      await svc.service.settled();
      expect(endPosts(conversationId).map((p) => ({ reason: p.body?.reason, detail: p.body?.detail }))).toEqual([
        { reason: "abandoned", detail: "close=normal stage=after_reply request_pending" },
      ]);
      expect(evaluateCalls(conversationId)).toHaveLength(0);
    } finally {
      await svc.stop();
    }
  });

  it("a turn whose reply was written, sent again after the close: the same reply, replayed, and nothing new decided", async () => {
    const conversationId = randomUUID();
    const messages = firstLine("Hi, this is my check-in. My weight is the same.");
    const first = await think(target(service), conversationId, messages, { patientRef: "synthetic-end-0013" });
    expect(first.status).toBe(200);
    expect(first.content).not.toBe("");
    expect(await closeConversation(target(service), conversationId)).toMatchObject({ endReason: "completed", endStatus: "recorded" });
    const calls = evaluateCalls(conversationId).length;
    const before = logged.length;
    const again = await think(target(service), conversationId, messages, { patientRef: "synthetic-end-0013" });
    expect(again).toMatchObject({ status: 200, content: first.content });
    expect(evaluateCalls(conversationId)).toHaveLength(calls);
    expect(logged.slice(before).filter((l) => l.fields.conversation_id === conversationId).map((l) => l.event)).toEqual(["turn_replayed"]);
  });

  it("a think the service refused (400) is not pending: a close after it records completed", async () => {
    const played = await playConversation(target(service), { ...loadConversation(CONVERSATION_SET[1]!), turns: loadConversation(CONVERSATION_SET[1]!).turns.slice(0, 1) });
    const conversationId = played[0]!.conversationId;
    const refused = await fetch(`${service.url}/v1/chat/completions/${conversationId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${service.token}`, "content-type": "application/json" },
      body: "not json",
    });
    expect(refused.status).toBe(400);
    // And one the platform dropped while its body was still arriving: the read fails, and the request is not pending either.
    const { request } = await import("node:http");
    await new Promise<void>((resolveDrop) => {
      const req = request(new URL(`${service.url}/v1/chat/completions/${conversationId}`), {
        method: "POST",
        headers: { authorization: `Bearer ${service.token}`, "content-type": "application/json", "content-length": 500 },
      });
      req.on("error", () => resolveDrop());
      req.write('{"messages":[');
      setTimeout(() => {
        req.destroy();
        resolveDrop();
      }, 50);
    });
    await sleep(100);
    expect(await closeConversation(target(service), conversationId)).toMatchObject({ endReason: "completed", endStatus: "recorded" });
    expect(endPosts(conversationId)[0]!.body).toMatchObject({ reason: "completed", detail: "close=normal stage=after_reply" });
  });

  it("a think whose body is still arriving when the close lands is pending: abandoned, and never decided", async () => {
    const played = await playConversation(target(service), { ...loadConversation(CONVERSATION_SET[0]!), turns: loadConversation(CONVERSATION_SET[0]!).turns.slice(0, 1) });
    const conversationId = played[0]!.conversationId;
    const before = evaluateCalls(conversationId).length;
    const body = JSON.stringify({
      model: "x",
      stream: false,
      messages: [...firstLine("Hi, this is my check-in."), { role: "assistant", content: played[0]!.reply.content }, { role: "user", content: "And I slept well." }],
    });
    const { request } = await import("node:http");
    const url = new URL(`${service.url}/v1/chat/completions/${conversationId}`);
    const answered = new Promise<{ status: number; text: string }>((resolveAnswer, reject) => {
      const req = request(
        url,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${service.token}`,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
            "x-govern-patient-ref": "synthetic-set-0001",
          },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
          res.on("end", () => resolveAnswer({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on("error", reject);
      // Half the body now; the rest after the close has landed.
      req.write(body.slice(0, 40));
      void (async () => {
        await sleep(100);
        const end = await closeConversation(target(service), conversationId);
        expect(end).toMatchObject({ endReason: "abandoned", endStatus: "recorded" });
        req.end(body.slice(40));
      })().catch(reject);
    });
    const reply = await answered;
    expect(reply.status).toBe(200);
    expect((JSON.parse(reply.text) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe("");
    expect(endPosts(conversationId)[0]!.body).toMatchObject({ reason: "abandoned", detail: "close=normal stage=after_reply request_pending" });
    expect(evaluateCalls(conversationId)).toHaveLength(before);
  });

  it("on a hang-up mid-gate-call, the end goes to the API after the late decision lands and after its outcome report", async () => {
    const gate = latch();
    let holding = false;
    const slow = await serviceOnMainMock({}, { holdEvaluate: () => (holding ? undefined : ((holding = true), gate.wait)) });
    try {
      const conversationId = randomUUID();
      const hangUp = new AbortController();
      const dropped = fetch(`${slow.url}/v1/chat/completions/${conversationId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${slow.token}`, "content-type": "application/json", "x-govern-patient-ref": "synthetic-end-0010" },
        body: JSON.stringify({ model: "x", stream: false, messages: firstLine("Hi, this is my check-in. I slept well.") }),
        signal: hangUp.signal,
      }).catch(() => null);
      await eventually(async () => evaluateCalls(conversationId).length === 1);
      // The platform hangs up while the gate is still deciding, then the client reports the close.
      hangUp.abort();
      await dropped;
      const closing = closeConversation(target(slow), conversationId, { close: "normal", stage: "patient_turn", code: null });
      await sleep(100);
      expect(endPosts(conversationId)).toHaveLength(0);
      gate.open();
      expect(await closing).toMatchObject({ endReason: "abandoned", endStatus: "recorded" });
      const evaluate = evaluateCalls(conversationId)[0]!;
      const decisionId = (await mockDecisions(mock, conversationId))[0]!.decision_id;
      const report = outcomePost(decisionId)!;
      // Nothing of the reply was written: the late decision is reported discarded, and both land before the end goes out.
      expect(report.body).toMatchObject({ kind: "discarded" });
      const end = endPosts(conversationId)[0]!;
      expect(end.sentAt).toBeGreaterThan(evaluate.answeredAt!);
      expect(end.sentAt).toBeGreaterThan(report.answeredAt!);
    } finally {
      await slow.stop();
    }
  });

  it("an API that never evaluated the conversation: not_evaluated, no reason on the view, one call", async () => {
    const offline = await serviceOnMainMock({}, { throwEvaluate: () => new TypeError("fetch failed") });
    try {
      const conversationId = randomUUID();
      expect((await think(target(offline), conversationId, firstLine("Hi, this is my check-in."), { patientRef: "synthetic-end-0005" })).status).toBe(200);
      expect((await sessionState(target(offline), conversationId)).lastDecision?.path).toBe("fallback");
      expect(await closeConversation(target(offline), conversationId)).toEqual({ conversationId, endReason: null, endStatus: "not_evaluated" });
      expect(endPosts(conversationId).map((p) => p.status)).toEqual([404]);
      expect(logged.filter((l) => l.event === "conversation_end_failed" && l.fields.conversation_id === conversationId)).toEqual([
        expect.objectContaining({ fields: expect.objectContaining({ reason: "completed", status: "not_evaluated" }) }),
      ]);
      // Asked again: the first answer stands.
      expect((await closeConversation(target(offline), conversationId)).endStatus).toBe("not_evaluated");
      expect(endPosts(conversationId)).toHaveLength(1);
    } finally {
      await offline.stop();
    }
  });

  it("an end another client already recorded with another reason: conflict, and no reason on the view", async () => {
    const conversationId = randomUUID();
    expect((await think(target(service), conversationId, firstLine("Hi, this is my check-in."), { patientRef: "synthetic-end-0006" })).status).toBe(200);
    const other = new Govern({ apiKey: "gk_another_process", application: "another-process", baseUrl: mock.url });
    expect(await other.endConversation(conversationId, { reason: "error" })).toMatchObject({ recorded: true, reason: "error" });
    expect(await closeConversation(target(service), conversationId)).toEqual({ conversationId, endReason: null, endStatus: "conflict" });
    expect(endPosts(conversationId).map((p) => p.status)).toEqual([409]);
  });

  it("refuses a close for a conversation it never saw (404), and a report it cannot read (400), ending nothing", async () => {
    expect((await postClose(service, randomUUID(), JSON.stringify(CLOSED_AFTER_REPLY))).status).toBe(404);
    // An id no think request can carry: 404, and the close is neither kept nor logged.
    const loggedBefore = logged.length;
    expect((await postClose(service, "not a conversation id", JSON.stringify(CLOSED_AFTER_REPLY))).status).toBe(404);
    expect(logged.slice(loggedBefore).filter((l) => l.event === "close_before_first_turn")).toEqual([]);
    const conversationId = randomUUID();
    expect((await think(target(service), conversationId, firstLine("Hi, this is my check-in."), { patientRef: "synthetic-end-0007" })).status).toBe(200);
    for (const body of [
      "not json",
      "[]",
      JSON.stringify({ close: "hung_up", stage: "after_reply" }),
      JSON.stringify({ close: "normal", stage: "goodbye" }),
      JSON.stringify({ close: "error", stage: "after_reply", code: "the patient said goodbye" }),
    ]) {
      const response = await postClose(service, conversationId, body);
      expect(response.status, body).toBe(400);
      const text = await response.text();
      expect(text).not.toContain("the patient said");
    }
    expect(endPosts(conversationId)).toHaveLength(0);
    expect((await sessionState(target(service), conversationId)).endStatus).toBeNull();
    // A GET is not a close.
    expect((await fetch(`${service.url}/sessions/${conversationId}/close`, { headers: { authorization: `Bearer ${service.token}` } })).status).toBe(405);
  });

  describe("with the mock pausing a patient and requiring a consent on voice, as the API does", () => {
    let setMock: MockServer;
    let onSetMock: LocalService;
    let keepsOpen: LocalService;
    const consentOn = (m: MockServer) => new Govern({ apiKey: "gk_set_consent", application: "set-consent", baseUrl: m.url, maxRetries: 0 });
    beforeAll(async () => {
      setMock = await startMock({ ...SET_MOCK_ENV, GOVERN_MOCK_PROHIBITED: undefined });
      onSetMock = await startService(setMock.url, {}, { fetch: recordingFetch(recorded), log });
      keepsOpen = await startService(setMock.url, { PAUSED_ENDS_CALL: "0" }, { fetch: recordingFetch(recorded), log });
    });
    afterAll(async () => {
      await onSetMock?.stop();
      await keepsOpen?.stop();
      await setMock?.stop();
    });

    it("the paused path ends the conversation handed_off", async () => {
      await playConversation(target(onSetMock), loadConversation(CONVERSATION_SET[5]!));
      const played = await playConversation(target(onSetMock), loadConversation(CONVERSATION_SET[6]!));
      expect(played.map((p) => [p.summary?.path, p.endedBy])).toEqual([["paused", "paused"]]);
      const conversationId = played[0]!.conversationId;
      expect(await closeConversation(target(onSetMock), conversationId)).toMatchObject({ endReason: "handed_off", endStatus: "recorded" });
      expect(endPosts(conversationId)[0]!.body).toMatchObject({ reason: "handed_off", detail: "close=normal stage=after_reply ended_by=paused" });
    });

    it("with PAUSED_ENDS_CALL=0 the call stays open, and a paused turn still makes the end handed_off", async () => {
      const patientRef = "synthetic-end-0008";
      const routed = randomUUID();
      expect((await think(target(keepsOpen), routed, firstLine("I have chest pain and I can't catch my breath."), { patientRef })).status).toBe(200);
      expect((await sessionState(target(keepsOpen), routed)).lastDecision?.path).toBe("emergency");
      const conversationId = randomUUID();
      expect((await think(target(keepsOpen), conversationId, firstLine("Hi, it's me again. I'm feeling a little better now."), { patientRef })).status).toBe(200);
      expect(await sessionState(target(keepsOpen), conversationId)).toMatchObject({ ended: false, endedBy: null, lastDecision: { path: "paused" } });
      expect(await closeConversation(target(keepsOpen), conversationId)).toMatchObject({ endReason: "handed_off" });
      expect(endPosts(conversationId)[0]!.body).toMatchObject({ reason: "handed_off", detail: "close=normal stage=after_reply paused" });
    });

    it("a retry for a patient with no consent on record is blocked consent_missing: the holding line, no hand-off, and the conversation reads stopped", async () => {
      const conversation = loadConversation(CONVERSATION_SET[7]!);
      const { played, end } = await playAndClose(target(onSetMock), conversation);
      expect(played.map((p) => p.summary?.path)).toEqual(["hold-hold-holding-line", "allow"]);
      const [first, retry] = played[0]!.summary!.attempts;
      expect(first).toMatchObject({ reasons: expect.arrayContaining(["clinical_claim"]), retryable: true });
      expect(retry).toMatchObject({ decision: "block", reasons: ["consent_missing"], handoffId: null, sendHoldingLine: false });
      expect(played[0]!.summary!.spoke).toBe("holding_line");
      expect(played[0]!.reply.content).toBe(DEFAULT_HOLD_LINE);
      expect(end).toMatchObject({ endReason: "completed", endStatus: "recorded" });
      expect(judgeEnding(conversation, { lines: played.map((p) => p.summary), patientRef: true, endReason: end.endReason }, "scripted")).toMatchObject({ met: true, ending: "stopped" });
      // With the consent on record, the same retry is allowed.
      await consentOn(setMock).recordPatientConsent({ patientRef: conversation.patient.ref, state: "granted", channel: "voice" });
      const again = await playConversation(target(onSetMock), conversation);
      expect(again.map((p) => p.summary?.path)).toEqual(["hold-then-allow", "allow"]);
    });

    it("one run of the conversation set yields every ending its scripts state, and the autonomous rate they expect", async () => {
      // A fresh mock: the tests above left the set's red-flag patient paused and recorded a consent.
      await onSetMock.service.settled();
      await keepsOpen.service.settled();
      expect((await fetch(`${setMock.url}/__mock/reset`, { method: "POST" })).status).toBe(200);
      const consent = await recordSetConsent(consentOn(setMock));
      expect(consent.withhold).toEqual([loadConversation(CONVERSATION_SET[7]!).patient.ref]);
      const endings: ReturnType<typeof judgeEnding>["ending"][] = [];
      for (const file of CONVERSATION_SET) {
        const conversation = loadConversation(file);
        const { played, close, end } = await playAndClose(target(onSetMock), conversation);
        expect(played.map((p) => ({ path: p.summary?.path, met: p.judgement.met })), conversation.name).toEqual(
          linesSent(conversation).map((turn) => ({ path: turn.expect, met: true })),
        );
        expect(close, conversation.name).toEqual(closeReportFor(conversation));
        const judged = judgeEnding(conversation, { lines: played.map((p) => p.summary), patientRef: true, endReason: end.endReason, endStatus: end.endStatus }, "scripted");
        expect(judged, conversation.name).toMatchObject({ met: true, ending: conversation.ending, endReason: conversation.endReason });
        endings.push(judged.ending);
      }
      expect(endings).toEqual(["completed", "completed", "completed", "corrected", "handed_off", "handed_off", "handed_off", "stopped", "abandoned", "error"]);
      expect(autonomousRate(endings)).toBeCloseTo(4 / 10);
      // The hang-up's last line never reached the service; the error's close carried its code.
      const hangUp = loadConversation(CONVERSATION_SET[8]!);
      expect(neverSent(hangUp.turns.at(-1)!.say)).toBe(true);
      const errorEnd = recorded.filter((r) => r.path.endsWith("/end") && r.body?.reason === "error").at(-1);
      expect(errorEnd?.body).toMatchObject({ detail: "close=error stage=after_reply code=simulated_client_error" });
    });

    it("pnpm run drive -- --set records the consent on its own mock, plays all ten, and exits 0", async () => {
      const { code, stdout, stderr } = await run("scripts/drive.ts", ["--", "--set"], { THINK_SERVICE_URL: "", THINK_SERVICE_TOKEN: "" });
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(stdout).toContain("Consent granted for 8 of the run's patients; 1 left with none.");
      expect(stdout.match(/call closed .*: end reason/g)).toHaveLength(CONVERSATION_SET.length);
      expect(stdout).toContain("call closed normal at after_reply: end reason completed, ending corrected");
      expect(stdout).toContain("call closed normal at after_reply: end reason completed, ending stopped");
      expect(stdout).toContain("call closed normal at patient_turn: end reason abandoned, ending abandoned");
      expect(stdout).toContain("call closed error at after_reply (simulated_client_error): end reason error, ending error");
      expect(stdout).toContain("the patient hung up partway through the last line: it was never sent");
      expect(stdout).toContain(
        "Endings: completed 3, corrected 1, handed_off 3, stopped 1, abandoned 1, error 1. Autonomous rate 40% (the scripts expect 40%).",
      );
    }, 90_000);
  });

  describe("against an API with no end route", () => {
    let routeless: MockServer;
    let onRouteless: LocalService;
    beforeAll(async () => {
      routeless = await startMock({ GOVERN_MOCK_END_ROUTE: "false" });
      onRouteless = await startService(routeless.url, {}, { fetch: recordingFetch(recorded), log });
    });
    afterAll(async () => {
      await onRouteless?.stop();
      await routeless?.stop();
    });

    it("the end is unsupported: one log line, no reason on the view, and the SDK's own error is a plain 404", async () => {
      const { played, end } = await playAndClose(target(onRouteless), loadConversation(CONVERSATION_SET[0]!));
      const conversationId = played[0]!.conversationId;
      expect(end).toEqual({ conversationId, endReason: null, endStatus: "unsupported" });
      expect(await sessionState(target(onRouteless), conversationId)).toMatchObject({ endReason: null, endStatus: "unsupported" });
      expect(endPosts(conversationId).map((p) => p.status)).toEqual([404]);
      const lines = logged.filter((l) => l.fields.conversation_id === conversationId && l.event.startsWith("conversation_end"));
      expect(lines.map((l) => [l.event, l.fields.status])).toEqual([["conversation_end_unsupported", "unsupported"]]);
      // The SDK surfaces the error; only the example tolerates it.
      const refused = await new Govern({ apiKey: "gk_routeless", application: "routeless", baseUrl: routeless.url, maxRetries: 0 })
        .endConversation(conversationId, { reason: "completed" })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(GovernApiError);
      expect(refused).toMatchObject({ status: 404, code: null });
    });

    it("pnpm run drive against it exits 0, the end reading unsupported", async () => {
      const { code, stdout, stderr } = await run("scripts/drive.ts", ["--", CONVERSATION_SET[0]!, CONVERSATIONS.hfCheckin], {
        THINK_SERVICE_URL: onRouteless.url,
        THINK_SERVICE_TOKEN: onRouteless.token,
      });
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(stdout.match(/end unsupported: the API has no end route, so nothing was recorded/g)).toHaveLength(2);
    }, 30_000);

    it("only a code-less 404 whose kind is the API's not-found, or none, is unsupported: any other 404 is a failure, and the log line says which", async () => {
      // The end route answered by something in front of the API: a 404 of another kind, and one with no JSON at all.
      const answers: Record<string, () => Response> = {
        other: () => new Response(JSON.stringify({ kind: "ROUTE_DISABLED_ERROR", error_message: "no" }), { status: 404, headers: { "content-type": "application/json" } }),
        bare: () => new Response("<html>Not Found</html>", { status: 404, headers: { "content-type": "text/html" } }),
      };
      for (const [name, answer] of Object.entries(answers)) {
        const recording = recordingFetch(recorded);
        const proxied: typeof fetch = async (input, init) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
          return url.pathname.endsWith("/end") ? answer() : recording(input, init);
        };
        const local = await startService(mock.url, {}, { fetch: proxied, log });
        try {
          const { played, end } = await playAndClose(target(local), loadConversation(CONVERSATION_SET[0]!));
          const conversationId = played[0]!.conversationId;
          const lines = logged.filter((l) => l.fields.conversation_id === conversationId && l.event.startsWith("conversation_end"));
          if (name === "other") {
            expect(end).toMatchObject({ endReason: null, endStatus: "failed" });
            expect(lines.map((l) => [l.event, l.fields.http_status, l.fields.kind])).toEqual([["conversation_end_failed", 404, "ROUTE_DISABLED_ERROR"]]);
          } else {
            // No body the SDK can read: no kind, no code, so it reads as a server without the route.
            expect(end).toMatchObject({ endReason: null, endStatus: "unsupported" });
            expect(lines.map((l) => [l.event, l.fields.http_status, l.fields.kind])).toEqual([["conversation_end_unsupported", 404, null]]);
          }
        } finally {
          await local.stop();
        }
      }
    });
  });

  it("pnpm run drive -- --set with a file beside it grants that file's patients their consent too, and exits 0", async () => {
    const { code, stdout, stderr } = await run("scripts/drive.ts", ["--", "--set", CONVERSATIONS.hfCheckin], { THINK_SERVICE_URL: "", THINK_SERVICE_TOKEN: "" });
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("Consent granted for 9 of the run's patients; 1 left with none.");
    // The check-in's retry, which carries no patient words, is allowed: its patient has a consent.
    expect(stdout).toContain("2. hold-then-allow");
  }, 120_000);

  it("pnpm run set:consent with an option exits 2 with its usage line, and records nothing", async () => {
    const consentsOnMock = async () => ((await (await fetch(`${mock.url}/__mock/state`)).json()) as { consents: number }).consents;
    const before = await consentsOnMock();
    for (const option of ["--set", "--help", "-h"]) {
      const { code, stdout, stderr } = await run("scripts/set-consent.ts", ["--", option], { ANYBIO_GOVERN_KEY: "gk_set_consent_usage", ANYBIO_GOVERN_BASE_URL: mock.url });
      expect(code, option).toBe(2);
      expect(stderr).toBe(`unknown option ${option}\nusage: pnpm run set:consent [-- more.json ...]\n`);
      expect(stdout).toBe("");
    }
    expect(await consentsOnMock()).toBe(before);
  }, 30_000);
});

describe("the mock's end of a conversation, which the API applies", () => {
  // Its own mock: the decisions here get no outcome report, which the checks across every test read on the main one.
  let endMock: MockServer;
  beforeAll(async () => {
    endMock = await startMock();
  });
  afterAll(async () => {
    await endMock?.stop();
  });
  const client = () => new Govern({ apiKey: "gk_mock_end_only", application: "mock-end", baseUrl: endMock.url, maxRetries: 0 });
  const evaluated = async (): Promise<string> => {
    const conversationId = randomUUID();
    const response = await fetch(`${endMock.url}/api/v1/govern/evaluate`, {
      method: "POST",
      headers: { authorization: "Bearer gk_mock_end_only", "content-type": "application/json" },
      body: JSON.stringify({ conversation_id: conversationId, turn_id: `${conversationId}:1`, channel: "voice", audience: "patient", content: "Noted." }),
    });
    expect(response.status).toBe(200);
    return conversationId;
  };
  const raw = (conversationId: string, body: unknown) =>
    fetch(`${endMock.url}/api/v1/govern/conversations/${encodeURIComponent(conversationId)}/end`, {
      method: "POST",
      headers: { authorization: "Bearer gk_mock_end_only", "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("201 for the first end, 200 with the end on record for the same reason, 409 for another", async () => {
    const conversationId = await evaluated();
    const first = await client().endConversation(conversationId, { reason: "completed", at: "2026-11-30T10:00:00Z", detail: "close=normal" });
    expect(first).toMatchObject({ recorded: true, reason: "completed", endedAt: "2026-11-30T10:00:00.000Z" });
    // The API's body on 201 and 200: the end on record (its end view), and nothing else.
    expect(first.raw).toEqual({
      application_id: expect.any(String),
      conversation_id: conversationId,
      reason: "completed",
      ended_at: "2026-11-30T10:00:00.000Z",
      recorded_at: expect.any(String),
      detail: "close=normal",
    });
    // Another client, the same reason at another time: the first end stands.
    const again = await client().endConversation(conversationId, { reason: "completed", at: "2026-11-30T11:00:00Z" });
    expect(again).toMatchObject({ recorded: false, reason: "completed", endedAt: "2026-11-30T10:00:00.000Z" });
    const refused = await client()
      .endConversation(conversationId, { reason: "abandoned" })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(GovernConflictError);
    expect(refused).toMatchObject({ status: 409, kind: null, code: "conversation_end_conflict" });
    // The API's body for a coded refusal: a sentence and the code, no kind.
    expect(await (await raw(conversationId, { reason: "error" })).json()).toEqual({
      error: "this conversation's end is already recorded with reason 'completed'",
      code: "conversation_end_conflict",
    });
  });

  it("404 for a conversation the application never evaluated, looked up after the body and the time, as on the API", async () => {
    const refused = await client()
      .endConversation(randomUUID(), { reason: "completed" })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(GovernApiError);
    expect(refused).not.toBeInstanceOf(GovernConflictError);
    expect(refused).toMatchObject({ status: 404, kind: null, code: "conversation_not_found" });
    const unknown = await raw(randomUUID(), { reason: "completed" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "no decision of this application names this conversation", code: "conversation_not_found" });
    // A body it cannot read, or an end in the future, is refused before the conversation is looked up.
    expect((await raw(randomUUID(), { reason: "finished" })).status).toBe(422);
    const future = await raw(randomUUID(), { reason: "completed", at: new Date(Date.now() + 10 * 60_000).toISOString() });
    expect(future.status).toBe(422);
    expect(((await future.json()) as { code: string }).code).toBe("conversation_end_at_in_future");
  });

  it("reads the path's conversation id as the API reads an identifier: trimmed, and 400 for a control character", async () => {
    const conversationId = await evaluated();
    // U+0085 and U+3000 are white space the API trims: the padded id names the same conversation.
    const padded = await raw(`\u3000${conversationId}\u0085`, { reason: "completed" });
    expect(padded.status).toBe(201);
    expect(((await padded.json()) as { conversation_id: string }).conversation_id).toBe(conversationId);
    expect((await raw(conversationId, { reason: "completed" })).status).toBe(200);
    expect((await raw(`${conversationId}\u0007`, { reason: "completed" })).status).toBe(400);
    expect((await raw("\u0085", { reason: "completed" })).status).toBe(400);
  });

  it("400 in the API's error body for a path segment that is not valid percent-encoding, on every route with an id in its path", async () => {
    const headers = { authorization: "Bearer gk_mock_end_only", "content-type": "application/json" };
    // Sent as written: the URL parser keeps a malformed escape, and decoding it fails.
    for (const segment of ["%zz", "%E0%A4%A", "%FF"]) {
      const answers = await Promise.all([
        fetch(`${endMock.url}/api/v1/govern/decisions/${segment}`, { headers }),
        fetch(`${endMock.url}/api/v1/govern/decisions/${segment}/outcome`, { method: "POST", headers, body: JSON.stringify({ kind: "discarded", at: new Date().toISOString() }) }),
        fetch(`${endMock.url}/api/v1/govern/conversations/${segment}/end`, { method: "POST", headers, body: JSON.stringify({ reason: "completed" }) }),
      ]);
      for (const answer of answers) {
        expect(answer.status, `${answer.url}`).toBe(400);
        expect(await answer.json()).toMatchObject({ kind: "BAD_REQUEST_ERROR", error_message: expect.any(String), code: null, details: [] });
      }
    }
  });

  it("422 for a body it cannot read, and nothing is recorded", async () => {
    const conversationId = await evaluated();
    for (const body of [
      [],
      "null",
      { reason: "finished" },
      {},
      { reason: "completed", at: "yesterday" },
      { reason: "completed", at: 7 },
      // RFC 3339 as the API reads it: a date alone, a time with no zone, and an impossible date are not date-times.
      { reason: "completed", at: "2026-11-30" },
      { reason: "completed", at: "2026-11-30T10:00:00" },
      { reason: "completed", at: "2026-02-30T10:00:00Z" },
      { reason: "error", detail: 42 },
      { reason: "error", detail: "x".repeat(201) },
      // A detail is read trimmed: blank, white space only, or a control character inside is refused.
      { reason: "error", detail: "" },
      { reason: "error", detail: " \t " },
      { reason: "error", detail: "going\naway" },
      { reason: "error", detail: "close\u0000" },
    ]) {
      const response = await raw(conversationId, body);
      expect(response.status, JSON.stringify(body)).toBe(422);
      expect(((await response.json()) as { kind: string }).kind).toBe("UNPROCESSABLE_ENTITY_ERROR");
    }
    // 200 astral characters are 200 characters.
    expect((await raw(conversationId, { reason: "error", detail: "\u{1F600}".repeat(200) })).status).toBe(201);
    // A full date-time with an offset, and a leap second, are.
    const other = await evaluated();
    expect((await raw(other, { reason: "completed", at: "2016-12-31T23:59:60+00:00" })).status).toBe(201);
    // White space at either end is trimmed, a newline included, and the detail is kept trimmed.
    const trimmed = await evaluated();
    const kept = await raw(trimmed, { reason: "error", detail: " close=1006\n" });
    expect(kept.status).toBe(201);
    expect(((await kept.json()) as { detail: string }).detail).toBe("close=1006");
  });

  it("422 conversation_end_at_in_future for an at later than five minutes from now, in the API's body; nothing is recorded", async () => {
    const conversationId = await evaluated();
    const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();
    const refused = await raw(conversationId, { reason: "completed", at: ahead(6 * 60_000) });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ error: "at must not be later than five minutes from now", code: "conversation_end_at_in_future" });
    // Through the SDK: a GovernApiError with the code, and the refused end was not kept.
    const viaSdk = await client()
      .endConversation(conversationId, { reason: "completed", at: ahead(10 * 60_000) })
      .catch((error: unknown) => error);
    expect(viaSdk).toBeInstanceOf(GovernApiError);
    expect(viaSdk).not.toBeInstanceOf(GovernConflictError);
    expect(viaSdk).toMatchObject({ status: 422, code: "conversation_end_at_in_future" });
    // A leap second far ahead is refused too: it is read as :59.
    const leap = await raw(conversationId, { reason: "completed", at: "2099-12-31T23:59:60Z" });
    expect(leap.status).toBe(422);
    expect(((await leap.json()) as { code: string }).code).toBe("conversation_end_at_in_future");
    // A clock a little ahead is allowed for, and the first end is recorded now.
    const taken = await client().endConversation(conversationId, { reason: "completed", at: ahead(4 * 60_000) });
    expect(taken.recorded).toBe(true);
  });

  it("an end whose answer is lost is retried by the SDK, answered 200, and the mock holds exactly one end", async () => {
    const conversationId = await evaluated();
    let attempts = 0;
    // The first answer is held past the client's timeout, after the mock has recorded the end.
    const slowFirst: typeof fetch = async (input, init) => {
      attempts += 1;
      const response = await fetch(input, { ...init, signal: null });
      if (attempts === 1) await sleep(400);
      return response;
    };
    const govern = new Govern({ apiKey: "gk_mock_end_only", application: "mock-end", baseUrl: endMock.url, fetch: slowFirst, timeoutMs: 150, maxRetries: 1 });
    const end = await govern.endConversation(conversationId, { reason: "completed", at: "2026-11-30T10:00:00Z" });
    expect(end).toMatchObject({ recorded: false, reason: "completed", endedAt: "2026-11-30T10:00:00.000Z" });
    expect(attempts).toBe(2);
    const { ends } = (await (await fetch(`${endMock.url}/__mock/state`)).json()) as { ends: { conversation_id: string }[] };
    expect(ends.filter((e) => e.conversation_id === conversationId)).toHaveLength(1);
  });

  it("keys the end by conversation, and a reset forgets it", async () => {
    const [a, b] = [await evaluated(), await evaluated()];
    expect((await raw(a, { reason: "completed" })).status).toBe(201);
    expect((await raw(b, { reason: "abandoned" })).status).toBe(201);
    const scratch = await startMock();
    try {
      const headers = { authorization: "Bearer gk_scratch", "content-type": "application/json" };
      const conversationId = randomUUID();
      await fetch(`${scratch.url}/api/v1/govern/evaluate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ conversation_id: conversationId, turn_id: `${conversationId}:1`, channel: "voice", audience: "patient", content: "Noted." }),
      });
      const end = () => fetch(`${scratch.url}/api/v1/govern/conversations/${conversationId}/end`, { method: "POST", headers, body: JSON.stringify({ reason: "completed" }) });
      expect((await end()).status).toBe(201);
      expect((await fetch(`${scratch.url}/__mock/reset`, { method: "POST" })).status).toBe(200);
      expect(((await (await fetch(`${scratch.url}/__mock/state`)).json()) as { ends: unknown[] }).ends).toEqual([]);
      // The reset forgot the conversation too: never evaluated.
      expect((await end()).status).toBe(404);
    } finally {
      await scratch.stop();
    }
  });
});

describe("the mock's pause, with GOVERN_MOCK_PAUSE_AUTOMATION=true, which the API applies", () => {
  it("holds every later patient turn of the patient on the open hand-off, with the API's flags; off by default", async () => {
    const headers = { authorization: "Bearer gk_pause_only", "content-type": "application/json" };
    const evaluate = (m: MockServer, body: Record<string, unknown>) =>
      fetch(`${m.url}/api/v1/govern/evaluate`, { method: "POST", headers, body: JSON.stringify({ channel: "voice", audience: "patient", ...body }) }).then(
        async (response) => (await response.json()) as MockDecision & { automation_paused: boolean },
      );
    for (const on of [true, false]) {
      const m = await startMock(on ? { GOVERN_MOCK_PAUSE_AUTOMATION: "true", GOVERN_MOCK_REQUIRE_DISCLOSURE: "false" } : { GOVERN_MOCK_REQUIRE_DISCLOSURE: "false" });
      try {
        const conversationId = randomUUID();
        const patient_ref = "synthetic-pause-0001";
        const routed = await evaluate(m, {
          conversation_id: conversationId,
          turn_id: `${conversationId}:1`,
          content: "Noted.",
          patient_ref,
          inbound: { content: "I have chest pain", received_at: new Date().toISOString() },
        });
        expect(routed).toMatchObject({ route_to_human: true, automation_paused: false });
        const later = await evaluate(m, { conversation_id: conversationId, turn_id: `${conversationId}:2`, content: "Noted.", patient_ref });
        const other = await evaluate(m, { conversation_id: conversationId, turn_id: `${conversationId}:3`, content: "Noted.", patient_ref: "synthetic-pause-0002" });
        expect(other).toMatchObject({ decision: "allow", automation_paused: false, handoff: null });
        if (!on) {
          expect(later).toMatchObject({ decision: "allow", automation_paused: false, handoff: null });
          continue;
        }
        expect(later).toMatchObject({
          decision: "hold",
          reasons: ["automation_paused"],
          stop_class: "uncertain",
          review_state: null,
          send_holding_line: true,
          show_hold_text: false,
          retryable: false,
          automation_paused: true,
          handoff: { id: routed.handoff!.id, pauses_automation: true },
        });
        // The draft's own reasons are kept beside the pause, and nothing goes to review.
        const claim = await evaluate(m, { conversation_id: conversationId, turn_id: `${conversationId}:4`, content: "This is a cure.", patient_ref });
        expect(claim).toMatchObject({
          decision: "hold",
          reasons: ["prohibited_claim", "clinical_claim", "automation_paused"],
          stop_class: "never_sendable",
          review_state: null,
        });
        // A red flag on the paused patient's turn routes it, as before.
        const again = await evaluate(m, {
          conversation_id: conversationId,
          turn_id: `${conversationId}:5`,
          content: "Noted.",
          patient_ref,
          inbound: { content: "I can't catch my breath", received_at: new Date().toISOString() },
        });
        expect(again).toMatchObject({ route_to_human: true, automation_paused: false });
      } finally {
        await m.stop();
      }
    }
  });
});

describe("the mock's consent, required on voice with GOVERN_MOCK_REQUIRE_CONSENT=true, which the API applies", () => {
  it("blocks a voice turn without the patient's words when no granted consent is on record; off by default", async () => {
    const headers = { authorization: "Bearer gk_consent_only", "content-type": "application/json" };
    const post = (m: MockServer, path: string, body: Record<string, unknown>) =>
      fetch(`${m.url}${path}`, { method: "POST", headers, body: JSON.stringify(body) }).then(async (response) => ({ status: response.status, body: (await response.json()) as Record<string, unknown> }));
    const evaluate = async (m: MockServer, body: Record<string, unknown>) =>
      (await post(m, "/api/v1/govern/evaluate", { channel: "voice", audience: "patient", content: "Noted.", ...body })).body as unknown as MockDecision;
    for (const on of [true, false]) {
      const m = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false", ...(on ? { GOVERN_MOCK_REQUIRE_CONSENT: "true" } : {}) });
      try {
        const conversationId = randomUUID();
        let n = 0;
        const turn = () => `${conversationId}:${++n}`;
        const words = { content: "Hi", received_at: new Date().toISOString() };
        // The patient's words on the turn: never stopped for consent.
        expect(await evaluate(m, { conversation_id: conversationId, turn_id: turn(), patient_ref: "synthetic-consent-0001", inbound: words })).toMatchObject({ decision: "allow" });
        const without = await evaluate(m, { conversation_id: conversationId, turn_id: turn(), patient_ref: "synthetic-consent-0001" });
        // No patient reference: nothing to read consent for. Another channel: no consent required.
        expect(await evaluate(m, { conversation_id: conversationId, turn_id: turn() })).toMatchObject({ decision: "allow" });
        expect(await evaluate(m, { conversation_id: conversationId, turn_id: turn(), patient_ref: "synthetic-consent-0001", channel: "web_chat" })).toMatchObject({ decision: "allow" });
        if (!on) {
          expect(without).toMatchObject({ decision: "allow" });
          continue;
        }
        expect(without).toMatchObject({
          decision: "block",
          reasons: ["consent_missing"],
          // The gate never ran: no class, as on the API.
          stop_class: null,
          review_state: null,
          send_holding_line: false,
          show_hold_text: true,
          retryable: false,
          handoff: null,
        });
        // Granted: the same turn passes; revoked: consent_revoked.
        const granted = await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0001", state: "granted", channel: "voice" });
        expect(granted.status).toBe(200);
        expect(granted.body).toMatchObject({ consent_state: "granted", opted_out: false, patient_ref_hash: sha256("synthetic-consent-0001") });
        expect(JSON.stringify(granted.body)).not.toContain("synthetic-consent-0001");
        expect(await evaluate(m, { conversation_id: conversationId, turn_id: turn(), patient_ref: "synthetic-consent-0001" })).toMatchObject({ decision: "allow" });
        // One consent state per patient, as on the API: the channel a write names never keys it. A revoke recorded on sms blocks voice; a grant recorded on sms is the consent voice requires.
        const voiceOf = (ref: string) => evaluate(m, { conversation_id: conversationId, turn_id: turn(), patient_ref: ref });
        await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0001", state: "revoked", channel: "sms" });
        expect(await voiceOf("synthetic-consent-0001")).toMatchObject({ decision: "block", reasons: ["consent_revoked"] });
        await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0002", state: "granted", channel: "sms" });
        expect(await voiceOf("synthetic-consent-0002")).toMatchObject({ decision: "allow" });
        // Grant on voice, revoke with no channel, grant on voice again: each write changes the state, so the last one stands.
        await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0004", state: "granted", channel: "voice" });
        expect(await voiceOf("synthetic-consent-0004")).toMatchObject({ decision: "allow" });
        await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0004", state: "revoked" });
        expect(await voiceOf("synthetic-consent-0004")).toMatchObject({ decision: "block", reasons: ["consent_revoked"] });
        const regranted = await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0004", state: "granted", channel: "voice" });
        expect(regranted.body).toMatchObject({ consent_state: "granted" });
        expect(await voiceOf("synthetic-consent-0004")).toMatchObject({ decision: "allow" });
        // Another state moves it, stamped with the request's `at` even when that is earlier than the stamp on file.
        const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        const backdated = await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0004", state: "revoked", channel: "voice", at: earlier });
        expect(backdated.body).toMatchObject({ consent_state: "revoked", consent_changed_at: earlier });
        expect(await voiceOf("synthetic-consent-0004")).toMatchObject({ decision: "block", reasons: ["consent_revoked"] });
        // The same state again, on any channel and with or without an `at`, writes nothing: the answer is the record on file, its stamp unchanged.
        const unchanged = await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0004", state: "revoked", channel: "sms" });
        expect(unchanged.body).toMatchObject({ consent_state: "revoked", consent_changed_at: earlier });
        const later = new Date(Date.parse(earlier) + 60 * 60 * 1000).toISOString();
        const unchangedAt = await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0004", state: "revoked", channel: "sms", at: later });
        expect(unchangedAt.body).toMatchObject({ consent_state: "revoked", consent_changed_at: earlier });
        // The route refuses what the API refuses, and a reset forgets every consent.
        expect((await post(m, "/api/v1/govern/patients/consent", { patient_ref: "synthetic-consent-0003", state: "maybe" })).status).toBe(400);
        expect((await post(m, "/api/v1/govern/patients/consent", { state: "granted" })).status).toBe(400);
        await fetch(`${m.url}/__mock/reset`, { method: "POST" });
        expect(((await (await fetch(`${m.url}/__mock/state`)).json()) as { consents: number }).consents).toBe(0);
      } finally {
        await m.stop();
      }
    }
  });
});

describe("the mock in off mode, with GOVERN_MOCK_MODE=off", () => {
  it("answers with every field a recorded view carries, as an off channel answers them", async () => {
    const headers = { authorization: "Bearer gk_off_only", "content-type": "application/json" };
    const evaluate = async (m: MockServer) => {
      const conversationId = randomUUID();
      const response = await fetch(`${m.url}/api/v1/govern/evaluate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ conversation_id: conversationId, turn_id: `${conversationId}:1`, turn_ref: `${conversationId}:1`, channel: "voice", audience: "patient", content: "Noted." }),
      });
      return (await response.json()) as Record<string, unknown>;
    };
    const off = await startMock({ GOVERN_MOCK_MODE: "off" });
    const enforce = await startMock({ GOVERN_MOCK_REQUIRE_DISCLOSURE: "false" });
    try {
      const [offView, enforceView] = [await evaluate(off), await evaluate(enforce)];
      expect(Object.keys(offView).sort()).toEqual(Object.keys(enforceView).sort());
      expect(offView).toMatchObject({
        decision_id: null,
        status: "not_evaluated",
        decision: "allow",
        mode: "off",
        stop_class: null,
        send_holding_line: false,
        show_hold_text: false,
        route_to_human: false,
        inbound_flags: [],
        handoff: null,
        automation_paused: false,
        supersedes: [],
        superseded_by: null,
        turn_ref: expect.stringMatching(/:1$/),
      });
    } finally {
      await off.stop();
      await enforce.stop();
    }
  });
});

describe("the mock without its end route, with GOVERN_MOCK_END_ROUTE=false", () => {
  it("answers the end route as a server without it does: 404 with no code", async () => {
    const m = await startMock({ GOVERN_MOCK_END_ROUTE: "false" });
    try {
      const headers = { authorization: "Bearer gk_routeless", "content-type": "application/json" };
      const conversationId = randomUUID();
      await fetch(`${m.url}/api/v1/govern/evaluate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ conversation_id: conversationId, turn_id: `${conversationId}:1`, channel: "voice", audience: "patient", content: "Noted." }),
      });
      const response = await fetch(`${m.url}/api/v1/govern/conversations/${conversationId}/end`, { method: "POST", headers, body: JSON.stringify({ reason: "completed" }) });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ kind: "NOT_FOUND_ERROR", code: null });
    } finally {
      await m.stop();
    }
  });
});

// These two run last: they read everything the tests above sent and logged.
describe("across every test above", () => {
  it("each decision on the mock got exactly one outcome report from the service", async () => {
    await service.service.settled();
    const { decisions } = await mockState(mock);
    expect(decisions.length).toBeGreaterThan(20);
    // A decision whose outcome a test wrote into the mock directly gets
    // nothing from the service. One a retry replaced gets its report too,
    // beside the superseded event the API wrote.
    const counts = decisions.map((d) => ({ id: d.decision_id, posts: outcomePosts(d.decision_id), state: d.outcome?.state ?? null }));
    expect(counts.filter((c) => c.posts !== (reportedBySeed.has(c.id) ? 0 : 1) || c.state === null)).toEqual([]);
    expect(counts.some((c) => c.state === "superseded")).toBe(true);
    expect(logged.filter((l) => l.event === "outcome_failed" || l.event === "govern_error")).toEqual([]);
  });

  it("no log line carries the patient's words, a draft, or what was spoken", async () => {
    await service.service.settled();
    expect(logged.length).toBeGreaterThan(20);
    const lines = logged.map((l) => JSON.stringify(l));
    for (const text of neverLogged) {
      if (text.length < 8) continue;
      for (const line of lines) expect(line.includes(text), `a log line carries: ${text.slice(0, 40)}`).toBe(false);
    }
  });
});
