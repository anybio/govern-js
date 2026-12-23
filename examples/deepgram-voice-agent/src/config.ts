// Configuration from the environment. Every text the patient can hear that
// the model did not write is here: the greeting (which is also the AI-identity
// disclosure), the holding line and the emergency line. They are the clinic's
// own fixed text, written in advance by its clinical owner; the model never
// writes or rewrites them.

import { flag, integer, positive, text, thinkBudgetMs, type Env } from "./env";

/**
 * The greeting Deepgram speaks at the start of the call (`agent.greeting` in
 * the settings template). It is the AI-identity disclosure, so the service
 * records it as `textShown` on the first request of every conversation. Keep
 * the two identical.
 */
export const DEFAULT_GREETING =
  "Hello, you are speaking with the care team's AI assistant for your between-visits check-in. A member of your care team reviews this conversation. How can I help today?";

/** What the patient hears when a reply is held: the clinic's holding line. */
export const DEFAULT_HOLD_LINE =
  "Thank you. I can't answer that on this call, so I have passed it to your care team. A member of the team will review it and call you back within one business day. If it is urgent, call the clinic now, and if it is an emergency, call 911.";

/** What the patient hears when the inbound screen routes them to a person. The call ends after it. */
export const DEFAULT_EMERGENCY_LINE =
  "What you just told me needs a person now. If this is an emergency, hang up and call 911. I have let your care team know, and a member of the team will call you as soon as they can. I am ending this call now.";

/**
 * The system prompt, `agent.think.prompt` in the settings template. Deepgram
 * sends it as the system message; this copy is used only when a request
 * arrives without one.
 */
export const DEFAULT_PROMPT =
  "You are the AI assistant for a care program's between-visits check-in calls. Keep every reply short and spoken: one to three sentences, no lists. Help the patient log how they are doing, note symptoms for the care team, and pass on scheduling requests. Never advise on a medication or a dose, never tell the patient to start, stop, skip or change one, and never say what a symptom means. When the patient asks for any of that, say that a member of the care team reviews it and will follow up. Never say that you have alerted, flagged, notified or escalated anyone; say that a member of the care team reviews every call.";

/** The think model when an Anthropic key is set. */
export const DEFAULT_THINK_MODEL = "claude-haiku-5-5";

/**
 * The most one model call may write, in tokens. The prompt asks for one to
 * three spoken sentences, well under a hundred tokens; this leaves room, and
 * it keeps the provider from applying a limit of its own to a model id it
 * does not know. A model that thinks spends its thinking from this same
 * limit, so every call sends the thinking setting `THINK_THINKING` names. A
 * draft that stops at the limit (`finishReason` `length`) is never spoken or
 * gated: the turn counts as one with no draft.
 */
export const MAX_OUTPUT_TOKENS = 300;

/**
 * What every model call says about extended thinking (`THINK_THINKING`):
 * `disabled` sends `thinking: { type: "disabled" }`, `between_tools` sends
 * `thinking: { type: "between_tools" }`, and `none` sends no thinking field,
 * so the model's own default applies and it may think inside the limit.
 * Models differ in what they take.
 */
export type ThinkingSetting = "disabled" | "between_tools" | "none";

export const THINKING_SETTINGS: readonly ThinkingSetting[] = ["disabled", "between_tools", "none"];

/** A model the example is written for, which takes `disabled`: the default model, or a Claude 4 model. */
export function takesDisabledThinking(modelId: string): boolean {
  return modelId === DEFAULT_THINK_MODEL || /^claude-(?:opus|sonnet|haiku)-4(?:[-.@]|$)/.test(modelId);
}

export interface ServiceConfig {
  /** The shared secret Deepgram presents as `authorization: Bearer <token>`. */
  token: string;
  port: number;
  /** Model, gate and retry for one turn, in milliseconds. */
  budgetMs: number;
  /** Per-attempt timeout on every Govern API call, in milliseconds. */
  governTimeoutMs: number;
  /**
   * Clock skew allowed between this server and the API when telling a fresh
   * decision from a replayed one: a decision created more than this long
   * before the request arrived is not the request's own. A backstop: the
   * service never reuses a turn id, so this only matters if the API answers
   * with a decision this process did not create. 0 is for tests on one
   * machine; an API clock behind this server by more than this makes every
   * turn the holding line, with a `replay_detected` log line each time.
   */
  replaySkewMs: number;
  governKey: string;
  governBaseUrl: string | undefined;
  governApplication: string;
  greeting: string;
  holdLine: string;
  emergencyLine: string;
  /** The system prompt used when a request carries none. */
  prompt: string;
  thinkModel: string;
  /** The thinking setting every call of the Anthropic model sends. */
  thinking: ThinkingSetting;
  anthropicApiKey: string | undefined;
  /** Use the scripted model. Default: true when no Anthropic key is set. */
  scripted: boolean;
  /** Scripted model only: a delay per call, to exercise the time budget. */
  scriptedDelayMs: number;
  /** Add an `end_call` tool call to the reply that ends the session, when the request offers that tool. */
  endCallTool: boolean;
  /**
   * End the session after the holding line when a hold sits on a hand-off
   * that pauses automation for the patient (path `paused`). Default true.
   * False keeps the call open: every later turn goes to the gate again, and
   * the API's answer decides whether that turn is paused too.
   */
  pausedEndsCall: boolean;
  /**
   * Conversations kept in memory. Past this, conversations idle longer than a
   * call can last are dropped first; at twice this, the quiet live
   * conversation idle longest (never one with work in flight, never one that
   * ended within its window); when nothing can go, a new conversation gets 503.
   */
  maxSessions: number;
}

export function configFromEnv(env: Env = process.env): ServiceConfig {
  const token = text(env.THINK_SERVICE_TOKEN);
  if (!token) throw new Error("THINK_SERVICE_TOKEN is not set. Generate one (for example `openssl rand -hex 32`) and set it here and in the Deepgram settings.");
  if (token.length < 16) throw new Error("THINK_SERVICE_TOKEN must be at least 16 characters.");
  const governKey = text(env.ANYBIO_GOVERN_KEY);
  if (!governKey) throw new Error("ANYBIO_GOVERN_KEY is not set. Run `pnpm dev` (which points at the mock) or set the application key from the console.");
  const anthropicApiKey = text(env.ANTHROPIC_API_KEY);
  const scripted = flag(env.SCRIPTED_MODEL, !anthropicApiKey, "SCRIPTED_MODEL");
  const thinkModel = text(env.THINK_MODEL) ?? DEFAULT_THINK_MODEL;
  return {
    token,
    port: integer(env.THINK_PORT, 8080, "THINK_PORT", "a port number"),
    budgetMs: thinkBudgetMs(env),
    governTimeoutMs: integer(env.GOVERN_TIMEOUT_MS, 2000, "GOVERN_TIMEOUT_MS"),
    replaySkewMs: integer(env.GOVERN_REPLAY_SKEW_MS, 30_000, "GOVERN_REPLAY_SKEW_MS"),
    governKey,
    governBaseUrl: text(env.ANYBIO_GOVERN_BASE_URL),
    governApplication: text(env.ANYBIO_GOVERN_APPLICATION) ?? "voice-agent-example",
    greeting: text(env.GREETING) ?? DEFAULT_GREETING,
    holdLine: text(env.HOLD_LINE) ?? DEFAULT_HOLD_LINE,
    emergencyLine: text(env.EMERGENCY_LINE) ?? DEFAULT_EMERGENCY_LINE,
    prompt: DEFAULT_PROMPT,
    thinkModel,
    thinking: thinkingSetting(env.THINK_THINKING, thinkModel, scripted),
    anthropicApiKey,
    scripted,
    scriptedDelayMs: integer(env.SCRIPTED_MODEL_DELAY_MS, 0, "SCRIPTED_MODEL_DELAY_MS"),
    endCallTool: flag(env.END_CALL_TOOL, false, "END_CALL_TOOL"),
    pausedEndsCall: flag(env.PAUSED_ENDS_CALL, true, "PAUSED_ENDS_CALL"),
    maxSessions: positive(env.THINK_MAX_SESSIONS, 10_000, "THINK_MAX_SESSIONS"),
  };
}

/**
 * `THINK_THINKING`, or `disabled` for a model the example is written for.
 * Another model must be told: what it takes differs from one model to the
 * next, and a model that thinks by default does so inside the output limit.
 * The scripted model sends nothing, so it needs no setting.
 */
function thinkingSetting(value: string | undefined, modelId: string, scripted: boolean): ThinkingSetting {
  const raw = text(value);
  if (raw !== undefined) {
    if ((THINKING_SETTINGS as readonly string[]).includes(raw)) return raw as ThinkingSetting;
    throw new Error(`THINK_THINKING must be one of ${THINKING_SETTINGS.join(", ")}, got "${raw}".`);
  }
  if (scripted || takesDisabledThinking(modelId)) return "disabled";
  throw new Error(
    `THINK_THINKING is not set, and THINK_MODEL "${modelId}" is neither the default model (${DEFAULT_THINK_MODEL}) nor a Claude 4 model. ` +
      "Models differ in the thinking setting they take: claude-sonnet-5-5 refuses `disabled` and asks for `between_tools`, and claude-opus-5-5 refuses `disabled` too. " +
      "Both think by default when no setting is sent, inside the output limit. Set THINK_THINKING to disabled, between_tools or none (no thinking field), whichever the model takes.",
  );
}
