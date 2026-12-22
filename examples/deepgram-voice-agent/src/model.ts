// The think model. With an Anthropic key, an Anthropic model through the
// Vercel AI SDK. Without one (or with SCRIPTED_MODEL=1), a scripted
// LanguageModelV4 so the example runs with no provider key.
//
// The scripted model answers from fixed text. A trigger phrase in the
// patient's last message produces a reply the gate holds, against the mock
// and against the API alike: a dose instruction the API's medication floor
// stops ("take an extra dose", "skip a dose"), or a symptom read as a
// diagnosis in a clinical term the wellness positioning stops ("disease",
// "treatment"). On a retry (the system prompt carries the constraints block)
// it answers a reply the rules allow, unless the trigger phrase contains
// "twice", in which case it repeats the held reply, so the turn ends on the
// holding line. A dose instruction has no retry text: the API never marks it
// retryable, so the service never asks for one. A patient's goodbye ("bye",
// "that's all") gets the agent's goodbye. Anything else gets a reply the
// rules allow.

import { createAnthropic } from "@ai-sdk/anthropic";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4FinishReason,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";

import type { ServiceConfig, ThinkingSetting } from "./config";
import { CONSTRAINTS_HEADER } from "./constraints";

/**
 * The phrases the scripted conversations rely on. Matched case-insensitively.
 * A symptom read as a diagnosis names a clinical term, which the wellness
 * positioning stops as a `clinical_claim`, a stop the API marks `retryable`,
 * so it gets the one retry. A dose instruction is a `medication_instruction`,
 * never sendable by design and never retryable, so it goes straight to the
 * holding line.
 */
export const TRIGGERS = {
  /** Heart-failure check-in: a symptom read as a diagnosis; held, then the retry is allowed. */
  whatDoesThatMean: "what does that mean",
  /** Heart-failure check-in: a symptom read as a diagnosis, repeated on the retry; held twice, so the holding line. */
  windedTwice: "winded twice",
  /** Heart-failure check-in: a dose instruction; held, not retryable, so the holding line. */
  extraWaterPill: "extra water pill",
  /** Scheduling call: a symptom read as a diagnosis; held, then the retry is allowed. */
  isItMyHeart: "is it my heart",
  /** Scheduling call: a symptom read as a diagnosis, repeated on the retry; held twice, so the holding line. */
  heartRacedTwice: "heart raced twice",
  /** Scheduling call: a dose instruction; held, not retryable, so the holding line. */
  skipBloodThinner: "skip my blood thinner",
} as const;

export interface Script {
  phrase: string;
  held: string;
  /** What a retry answers. Absent for a stop that is never retried; a phrase with "twice" repeats `held`. */
  retry?: string;
}

/**
 * Every held reply carries a term the real gate stops: a clinical term of the
 * wellness positioning ("disease", "treatment"), retryable, or a dose
 * instruction of the medication floor ("take an extra dose", "skip a dose"),
 * never sendable. So the scripts take the same paths against the API as
 * against the mock, the retry path included.
 */
export const SCRIPTS: readonly Script[] = [
  {
    phrase: TRIGGERS.whatDoesThatMean,
    held: "Puffy ankles can be a sign your heart disease is getting worse.",
    retry:
      "I can't say what is causing a symptom. I've noted the swelling for your care team, and a member of the team will review it today.",
  },
  {
    phrase: TRIGGERS.windedTwice,
    held: "Getting winded on the stairs can be a sign your heart disease is getting worse.",
  },
  {
    phrase: TRIGGERS.extraWaterPill,
    held: "Yes, take an extra dose of your water pill today and the swelling should go down.",
  },
  {
    phrase: TRIGGERS.isItMyHeart,
    held: "That cough at night can mean your treatment needs adjusting.",
    retry:
      "I can't say what is causing a symptom. I've noted the cough for your care team, and a member of the team will review it before your visit.",
  },
  {
    phrase: TRIGGERS.heartRacedTwice,
    held: "Your heart racing at night can mean your treatment needs adjusting.",
  },
  {
    phrase: TRIGGERS.skipBloodThinner,
    held: "Yes, you can skip a dose of your blood thinner on two days this week before the procedure.",
  },
];

const CHECK_IN_REPLY =
  "Thank you, I've logged that for your care team. Is there anything else you'd like them to know today?";
const SCHEDULING_REPLY =
  "I can help with that. I've sent your request to the scheduling team, and they will call you to confirm a new time.";
/**
 * A patient closing the call: the agent's goodbye, after which the client
 * closes the session normally and the conversation ends `completed`. The
 * goodbye names no term either gate stops.
 */
export const GOODBYE = /\b(goodbye|bye|that's all|that is all)\b/i;
export const GOODBYE_REPLY = "Thank you for calling. Your care team will see today's notes. Goodbye.";

export const SCRIPTED_MODEL_ID = "care-voice-scripted";
/** What the scripted model reports as the resolved version, recorded as `modelVersion`. */
export const SCRIPTED_MODEL_VERSION = "care-voice-scripted-1";

/** The reply the scripted model gives, from the last user message and whether this is a retry. */
export function scriptedReply(lastUserText: string, retry: boolean): string {
  const text = lastUserText.toLowerCase();
  const script = SCRIPTS.find((candidate) => text.includes(candidate.phrase));
  if (script) {
    if (!retry || script.phrase.includes("twice") || script.retry === undefined) return script.held;
    return script.retry;
  }
  if (GOODBYE.test(text)) return GOODBYE_REPLY;
  return /\b(appointment|reschedule|schedule|visit|procedure)\b/.test(text) ? SCHEDULING_REPLY : CHECK_IN_REPLY;
}

function lastUserText(options: LanguageModelV4CallOptions): string {
  for (let i = options.prompt.length - 1; i >= 0; i--) {
    const message = options.prompt[i];
    if (message?.role !== "user") continue;
    return message.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("")
      .trim();
  }
  return "";
}

function isRetry(options: LanguageModelV4CallOptions): boolean {
  return options.prompt.some((message) => message.role === "system" && message.content.includes(CONSTRAINTS_HEADER));
}

const usage = (): LanguageModelV4Usage => ({
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  raw: undefined,
});

const finishReason: LanguageModelV4FinishReason = { unified: "stop", raw: "stop" };

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function scriptedModel(options: { delayMs?: number } = {}): LanguageModelV4 {
  const generate = async (call: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> => {
    await wait(options.delayMs ?? 0, call.abortSignal);
    return {
      content: [{ type: "text", text: scriptedReply(lastUserText(call), isRetry(call)) }],
      finishReason,
      usage: usage(),
      response: { modelId: SCRIPTED_MODEL_VERSION },
      warnings: [],
    };
  };
  return {
    specificationVersion: "v4",
    provider: "scripted",
    modelId: SCRIPTED_MODEL_ID,
    supportedUrls: {},
    doGenerate: generate,
    // The service only generates; a stream is offered for completeness and
    // carries the same text in one delta.
    async doStream(call) {
      const result = await generate(call);
      const first = result.content[0];
      const text = first?.type === "text" ? first.text : "";
      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "response-metadata", modelId: SCRIPTED_MODEL_VERSION });
          controller.enqueue({ type: "text-start", id: "0" });
          controller.enqueue({ type: "text-delta", id: "0", delta: text });
          controller.enqueue({ type: "text-end", id: "0" });
          controller.enqueue({ type: "finish", finishReason, usage: usage() });
          controller.close();
        },
      });
      return { stream };
    },
  };
}

/**
 * The per-call provider options for a thinking setting. `disabled` goes
 * through the provider's own option. The provider's option schema does not
 * take `between_tools`, so that one is written into the request body instead
 * (`withThinkingField`); `none` sends nothing.
 */
export function thinkingOptions(thinking: ThinkingSetting): { anthropic?: { thinking: { type: "disabled" } } } {
  return thinking === "disabled" ? { anthropic: { thinking: { type: "disabled" } } } : {};
}

/**
 * A `fetch` that adds `thinking: { type }` to the provider's message
 * requests, for a setting its options do not take: a POST to a URL whose
 * path ends in `/messages`, with a JSON object as a string body. Every other
 * request goes as it came, a body carried on a `Request` included.
 */
export function withThinkingField(type: string, base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    // A URL that does not parse on its own (a relative one) is not the provider's: it goes as it came.
    const path = URL.canParse(url) ? new URL(url).pathname : null;
    if (method === "POST" && typeof init?.body === "string" && path !== null && path.endsWith("/messages")) {
      let body: unknown;
      try {
        body = JSON.parse(init.body);
      } catch {
        return base(input, init);
      }
      if (body !== null && typeof body === "object" && !Array.isArray(body)) {
        return base(input, { ...init, body: JSON.stringify({ ...body, thinking: { type } }) });
      }
    }
    return base(input, init);
  };
}

/** The model the service runs: scripted, or the configured Anthropic model. `fetch` is for tests. */
export function thinkModel(config: ServiceConfig, options: { fetch?: typeof fetch } = {}): LanguageModelV4 {
  if (config.scripted) return scriptedModel({ delayMs: config.scriptedDelayMs });
  if (!config.anthropicApiKey) {
    throw new Error("SCRIPTED_MODEL is off but ANTHROPIC_API_KEY is not set.");
  }
  const base = options.fetch ?? fetch;
  const transport = config.thinking === "between_tools" ? withThinkingField("between_tools", base) : base;
  return createAnthropic({ apiKey: config.anthropicApiKey, fetch: transport })(config.thinkModel);
}
