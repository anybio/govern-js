// Shared by the driver, the latency harness and the tests: start the mock and
// the service locally, and play a scripted conversation through the service
// the way the platform calls it (OpenAI Chat Completions request, the
// history growing turn by turn, the conversation id in the path, the bearer
// header).

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

import type { CloseReport } from "../src/close";
import { configFromEnv, type ServiceConfig } from "../src/config";
import { silentLogger, type Logger } from "../src/log";
import { createService, type Service, type ServiceOverrides } from "../src/server";
import type { TurnSummary } from "../src/think";
import { configuredServiceTarget, thinkBudgetMs } from "./call/env";
import { reportClose, sessionView, type EndView, type SessionView } from "./call/platform";
import { loadSettingsTemplate, type SettingsMessage } from "./call/settings";
import { closeReportFor, linesSent, type Conversation, type ConversationTurn } from "./conversation";
import { judgeTurn, type JudgeOptions, type Judgement, type ModelMode } from "./judge";
import { EXAMPLE_ROOT } from "./paths";

export { EXAMPLE_ROOT, sessionView, type EndView, type SessionView };
export { CONVERSATIONS, CONVERSATION_SET, closeReportFor, linesSent, loadConversation, truncate, type Conversation, type ConversationTurn } from "./conversation";
const MOCK_SERVER = resolve(EXAMPLE_ROOT, "../mock-server/server.mjs");

/** The settings template, read for what the platform would put on each request. */
export type SettingsTemplate = SettingsMessage;

export function loadSettings(): SettingsTemplate {
  return loadSettingsTemplate();
}

// ---------------------------------------------------------------------------
// Local processes
// ---------------------------------------------------------------------------

export async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolvePort(port));
    });
  });
}

export interface MockServer {
  url: string;
  /** Lines the mock printed: ids, codes and statuses. */
  output: string[];
  stop(): Promise<void>;
}

/**
 * The mock's environment: `PATH` (`Path` on Windows) and the `GOVERN_MOCK_*` variables from
 * `base`, then its port, enforce and the clinical rules, then `env`. Nothing
 * else: the keys in this process's environment (the application key, the
 * model and voice platform keys) never reach the mock. A name `env` sets to
 * undefined is left out, so a test can unset a variable the runner's
 * environment sets.
 */
export function mockEnvironment(base: Record<string, string | undefined>, port: number, env: Record<string, string | undefined> = {}): Record<string, string> {
  const merged: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(base)) {
    if (name.toUpperCase() === "PATH" || name.startsWith("GOVERN_MOCK_")) merged[name] = value;
  }
  Object.assign(merged, { PORT: String(port), GOVERN_MOCK_MODE: "enforce", GOVERN_MOCK_CLINICAL_RULES: "true" }, env);
  return Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** Starts `examples/mock-server` on a free port with the clinical rules on; a variable set to undefined in `env` is unset. */
export async function startMock(env: Record<string, string | undefined> = {}): Promise<MockServer> {
  const port = await freePort();
  const output: string[] = [];
  const child: ChildProcess = spawn(process.execPath, [MOCK_SERVER], {
    env: mockEnvironment(process.env, port, env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => output.push(...chunk.toString("utf8").trimEnd().split("\n")));
  child.stderr?.on("data", (chunk: Buffer) => output.push(...chunk.toString("utf8").trimEnd().split("\n")));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) break;
    } catch {
      // not up yet
    }
    if (child.exitCode !== null) throw new Error(`the mock exited with ${child.exitCode}: ${output.join("\n")}`);
    if (Date.now() > deadline) {
      child.kill("SIGTERM");
      throw new Error("the mock did not start within 10 s");
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return {
    url,
    output,
    stop: () =>
      new Promise<void>((done) => {
        // A child killed by a signal keeps exitCode null; signalCode says it is gone.
        if (child.exitCode !== null || child.signalCode !== null) return done();
        child.once("exit", () => done());
        child.kill("SIGTERM");
      }),
  };
}

export interface LocalService {
  url: string;
  token: string;
  service: Service;
  config: ServiceConfig;
  stop(): Promise<void>;
}

/** Runs the service in this process on a free port, keyless, against the given Govern base URL. */
export async function startService(
  governBaseUrl: string,
  env: Record<string, string> = {},
  overrides: ServiceOverrides & { log?: Logger } = {},
): Promise<LocalService> {
  const token = randomBytes(24).toString("hex");
  const config = configFromEnv({
    THINK_SERVICE_TOKEN: token,
    ANYBIO_GOVERN_KEY: "gk_mock_local_only",
    ANYBIO_GOVERN_BASE_URL: governBaseUrl,
    SCRIPTED_MODEL: "1",
    ...env,
  });
  const service = createService(config, { log: silentLogger, ...overrides });
  await new Promise<void>((done) => service.server.listen(0, "127.0.0.1", () => done()));
  const { port } = service.server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, token, service, config, stop: () => service.close() };
}

// ---------------------------------------------------------------------------
// Playing a conversation
// ---------------------------------------------------------------------------

export interface ChatMessage {
  role: string;
  content: string;
}

export interface ThinkReply {
  status: number;
  contentType: string;
  /** The assistant text the platform would speak. */
  content: string;
  /** Tool calls on the reply, by function name. */
  toolCalls: string[];
  finishReason: string | null;
  /** The raw body, for the tests that check the framing. */
  raw: string;
}

/** Reads either response form into the text the platform would speak. */
export async function readThinkReply(response: Response): Promise<ThinkReply> {
  const raw = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  const reply: ThinkReply = { status: response.status, contentType, content: "", toolCalls: [], finishReason: null, raw };
  if (response.status !== 200) return reply;
  if (contentType.startsWith("text/event-stream")) {
    for (const block of raw.split("\n\n")) {
      const line = block.trim();
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6);
      if (data === "[DONE]") continue;
      const chunk = JSON.parse(data) as {
        choices: { delta: { content?: string; tool_calls?: { function: { name: string } }[] }; finish_reason: string | null }[];
      };
      const choice = chunk.choices[0];
      if (!choice) continue;
      if (choice.delta.content) reply.content += choice.delta.content;
      for (const call of choice.delta.tool_calls ?? []) reply.toolCalls.push(call.function.name);
      if (choice.finish_reason) reply.finishReason = choice.finish_reason;
    }
  } else {
    const body = JSON.parse(raw) as {
      choices: { message: { content: string | null; tool_calls?: { function: { name: string } }[] }; finish_reason: string }[];
    };
    const choice = body.choices[0];
    reply.content = choice?.message.content ?? "";
    reply.toolCalls = (choice?.message.tool_calls ?? []).map((call) => call.function.name);
    reply.finishReason = choice?.finish_reason ?? null;
  }
  return reply;
}

export interface Target {
  url: string;
  token: string;
}

export interface ThinkRequestOptions {
  stream?: boolean;
  patientRef?: string;
  /** Put the id in `x-govern-conversation` instead of the path. */
  idInHeader?: boolean;
  tools?: boolean;
}

/** One think request, shaped as the platform sends it. */
export async function think(target: Target, conversationId: string, messages: ChatMessage[], options: ThinkRequestOptions = {}): Promise<ThinkReply> {
  const settings = loadSettings();
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${target.token}`,
  };
  if (options.patientRef) headers["x-govern-patient-ref"] = options.patientRef;
  if (options.idInHeader) headers["x-govern-conversation"] = conversationId;
  const body: Record<string, unknown> = {
    model: settings.agent.think.provider.model,
    temperature: settings.agent.think.provider.temperature,
    stream: options.stream ?? false,
    messages,
  };
  if (options.tools) {
    body.tools = (settings.agent.think.functions ?? []).map((fn) => ({
      type: "function",
      function: { name: fn.name, description: fn.description, parameters: fn.parameters },
    }));
  }
  const path = options.idInHeader ? "/v1/chat/completions" : `/v1/chat/completions/${encodeURIComponent(conversationId)}`;
  const response = await fetch(`${target.url}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return readThinkReply(response);
}

/** The session of a conversation the service has seen (`sessionView` in call/platform.ts, which a 404 makes null). */
export async function sessionState(target: Target, conversationId: string): Promise<SessionView> {
  const view = await sessionView(target, conversationId);
  if (!view) throw new Error("GET /sessions answered 404");
  return view;
}

/** The history at the start of a call: the system prompt and the greeting the platform spoke. */
export function openingMessages(): ChatMessage[] {
  const settings = loadSettings();
  return [
    { role: "system", content: settings.agent.think.prompt },
    { role: "assistant", content: settings.agent.greeting },
  ];
}

export interface PlayedTurn {
  index: number;
  turn: ConversationTurn;
  conversationId: string;
  reply: ThinkReply;
  summary: TurnSummary | null;
  /** The speculative requests sent before the line, in order: each reply dropped, never added to the history. */
  speculative: { say: string; reply: ThinkReply; summary: TurnSummary | null }[];
  ended: boolean;
  /** Why the session ended, when it did. */
  endedBy: SessionView["endedBy"];
  /** Round trip seen by the caller, in milliseconds. */
  roundTripMs: number;
  /** The turn judged as `judge` says: its scripted path, or the invariants. */
  judgement: Judgement;
  /** `judgement.met`. */
  matched: boolean;
}

export interface PlayOptions {
  stream?: boolean;
  /** Send the patient reference header (default true): the red-flag screen needs it. */
  patientRef?: boolean;
  /** How each turn is judged (default: the scripted path). */
  judge?: JudgeOptions;
  onTurn?: (played: PlayedTurn) => void;
}

const SCRIPTED_JUDGE: JudgeOptions = { mode: "scripted", budgetMs: Number.POSITIVE_INFINITY };

/**
 * Plays a scripted conversation turn by turn: each request carries the whole
 * history so far, the reply is appended as the assistant's message, and the
 * decision is read back from `GET /sessions/:id`, as a client would. A turn's
 * speculative lines go first, each as its own request for the same turn
 * whose reply is dropped, as the platform does when the patient keeps
 * talking after a pause.
 */
export async function playConversation(target: Target, conversation: Conversation, options: PlayOptions = {}): Promise<PlayedTurn[]> {
  const conversationId = randomUUID();
  const messages = openingMessages();
  const played: PlayedTurn[] = [];
  const request = {
    stream: options.stream ?? false,
    ...(options.patientRef === false ? {} : { patientRef: conversation.patient.ref }),
  };
  for (const [index, turn] of conversation.turns.entries()) {
    const speculative: PlayedTurn["speculative"] = [];
    for (const say of turn.speculative ?? []) {
      const dropped = await think(target, conversationId, [...messages, { role: "user", content: say }], request);
      if (dropped.status !== 200) throw new Error(`turn ${index + 1}, speculative, answered ${dropped.status}: ${dropped.raw.slice(0, 200)}`);
      speculative.push({ say, reply: dropped, summary: (await sessionState(target, conversationId)).lastDecision });
    }
    messages.push({ role: "user", content: turn.say });
    const started = performance.now();
    const reply = await think(target, conversationId, messages, request);
    const roundTripMs = Math.round((performance.now() - started) * 10) / 10;
    if (reply.status !== 200) throw new Error(`turn ${index + 1} answered ${reply.status}: ${reply.raw.slice(0, 200)}`);
    messages.push({ role: "assistant", content: reply.content });
    const state = await sessionState(target, conversationId);
    const judgement = judgeTurn(turn, { summary: state.lastDecision, ended: state.ended, heard: reply.content }, options.judge ?? SCRIPTED_JUDGE);
    const result: PlayedTurn = {
      index,
      turn,
      conversationId,
      reply,
      summary: state.lastDecision,
      speculative,
      ended: state.ended,
      endedBy: state.endedBy,
      roundTripMs,
      judgement,
      matched: judgement.met,
    };
    played.push(result);
    options.onTurn?.(result);
    if (state.ended) break;
  }
  return played;
}

/**
 * The close the text driver reports when a conversation has been played: it
 * read every reply before it sent the next line, so the call closes
 * normally, after the agent's last reply. A conversation the service ended
 * (an emergency, a pause) closes the same way.
 */
export const CLOSED_AFTER_REPLY: CloseReport = { close: "normal", stage: "after_reply", code: null };

/**
 * Tells the service the call closed, as the platform's client does when the
 * agent session closes, and returns the end it recorded. Throws when the
 * service never saw the conversation.
 */
export async function closeConversation(target: Target, conversationId: string, report: CloseReport = CLOSED_AFTER_REPLY): Promise<EndView> {
  const end = await reportClose(target, conversationId, report);
  if (!end) throw new Error("POST /sessions/:id/close answered 404");
  return end;
}

/** What the conversation set needs of a mock: it pauses a patient and requires a consent on voice, as the API does. */
export const SET_MOCK_ENV: Readonly<Record<string, string>> = { GOVERN_MOCK_PAUSE_AUTOMATION: "true", GOVERN_MOCK_REQUIRE_CONSENT: "true" };

export interface PlayedConversation {
  conversationId: string;
  /** The lines sent, as `playConversation` played them; a `hang-up` script's last line is never sent. */
  played: PlayedTurn[];
  /** The close the client reported, by how the script closes (`closeReportFor`). */
  close: CloseReport;
  /** The end the service recorded. */
  end: EndView;
}

/**
 * Plays a conversation and closes the call the way its script says
 * (`closing`): after the agent's goodbye, on a hang-up before the last
 * line's reply (the line is never sent), or on a client error after the
 * last reply. Returns what was played and the end the service recorded.
 */
export async function playAndClose(target: Target, conversation: Conversation, options: PlayOptions = {}): Promise<PlayedConversation> {
  const played = await playConversation(target, { ...conversation, turns: linesSent(conversation) }, options);
  const first = played[0];
  if (!first) throw new Error(`${conversation.name}: no line was played, so there is no call to close`);
  const close = closeReportFor(conversation);
  const end = await closeConversation(target, first.conversationId, close);
  return { conversationId: first.conversationId, played, close, end };
}

/** A problem with the command or the environment, found before anything runs: the scripts exit 2 with its message. */
export class SetupError extends Error {}

/**
 * What the local run sets for the service it starts, whatever the
 * environment says: its own token, the mock's key and URL, the model (which
 * `--model` picks), and the port (it listens on a free one).
 */
export const LOCAL_RUN_SETS: ReadonlySet<string> = new Set(["THINK_SERVICE_TOKEN", "ANYBIO_GOVERN_KEY", "ANYBIO_GOVERN_BASE_URL", "SCRIPTED_MODEL", "THINK_PORT"]);

export interface ResolvedTarget {
  target: Target;
  local: boolean;
  /** The service's think budget: the local service's own, or `THINK_BUDGET_MS` for a running one. */
  budgetMs: number;
  /** The local service's configuration; undefined for a running one. */
  config?: ServiceConfig;
  stop(): Promise<void>;
}

/**
 * The service to talk to: `THINK_SERVICE_URL` and `THINK_SERVICE_TOKEN`, or a
 * local mock and service. The local service reads the service's variables
 * from `env` (`PAUSED_ENDS_CALL`, `THINK_BUDGET_MS`, `THINK_MODEL` and the
 * rest), all but `LOCAL_RUN_SETS`. Locally, the scripted model; with
 * `model: "real"`, the Anthropic model, which needs `ANTHROPIC_API_KEY`:
 * without it, or with a value the service refuses, this throws a
 * `SetupError` before any turn is played. `mockEnv` adds to the local
 * mock's environment (the conversation set turns its pause on).
 */
export async function resolveTarget(
  options: { model?: ModelMode; env?: Record<string, string | undefined>; mockEnv?: Record<string, string | undefined> } = {},
): Promise<ResolvedTarget> {
  const env = options.env ?? process.env;
  const setup = <T>(read: () => T): T => {
    try {
      return read();
    } catch (error) {
      throw new SetupError((error as Error).message);
    }
  };
  const configured = setup(() => configuredServiceTarget(env));
  if (configured) return { target: configured, local: false, budgetMs: setup(() => thinkBudgetMs(env)), stop: async () => {} };
  // The service's variables as they are set here, except the ones the local run sets itself.
  const serviceEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && !LOCAL_RUN_SETS.has(name)) serviceEnv[name] = value;
  serviceEnv.SCRIPTED_MODEL = options.model === "real" ? "0" : "1";
  if (options.model === "real" && !env.ANTHROPIC_API_KEY?.trim()) {
    throw new SetupError("--model real runs the local service with the Anthropic model: set ANTHROPIC_API_KEY, or point THINK_SERVICE_URL at a running service.");
  }
  const mock = await startMock(options.mockEnv);
  let local: LocalService;
  try {
    local = await startService(mock.url, serviceEnv);
  } catch (error) {
    await mock.stop();
    // The service refused its configuration (a value it does not take): a setup problem, before any turn.
    throw new SetupError((error as Error).message);
  }
  return {
    target: { url: local.url, token: local.token },
    local: true,
    budgetMs: local.config.budgetMs,
    config: local.config,
    stop: async () => {
      await local.stop();
      await mock.stop();
    },
  };
}
