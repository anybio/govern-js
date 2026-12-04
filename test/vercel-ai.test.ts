import { describe, expect, expectTypeOf, it } from "vitest";

import { sha256Hex } from "../src/crypto";
import { GovernConfigError } from "../src/errors";
import {
  PROVIDER_METADATA_KEY,
  withGovern,
  type GovernCallOptions,
  type LanguageModelCallOptions,
  type StreamPart,
} from "../src/vercel-ai";
import { DRAFT, HOLD, collect, decisionView, deferred, fetchMock, jsonResponse, makeClient, outcomeTrail, tick } from "./helpers";

/**
 * Join the text parts of a generate result. The middleware's own `textOf` is
 * internal and stays that way; a test reaching for it was how it came to be
 * exported.
 */
function textOf(content: readonly { type: string }[]): string {
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
}

const params = {
  prompt: [],
  providerOptions: { anybioGovern: { conversationId: "conv-1", turnId: "turn-1" } },
} as unknown as LanguageModelCallOptions;

const finishPart = { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: {} } as unknown as StreamPart;

function sourceParts(text: string[]): StreamPart[] {
  return [
    { type: "stream-start", warnings: [] } as StreamPart,
    { type: "text-start", id: "t" },
    ...text.map((delta): StreamPart => ({ type: "text-delta", id: "t", delta })),
    { type: "text-end", id: "t" },
    finishPart,
  ];
}

function streamOf(parts: StreamPart[]): ReadableStream<StreamPart> {
  return new ReadableStream<StreamPart>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

type WrapStreamArgs = Parameters<NonNullable<ReturnType<typeof withGovern>["wrapStream"]>>[0];
type WrapGenerateArgs = Parameters<NonNullable<ReturnType<typeof withGovern>["wrapGenerate"]>>[0];
type GenerateResult = Awaited<ReturnType<WrapGenerateArgs["doGenerate"]>>;

const unusedGenerate = async (): Promise<GenerateResult> => {
  throw new Error("doGenerate is not used by this test");
};

describe("anybioGovern middleware: wrapGenerate", () => {
  const generateResult = {
    content: [{ type: "text", text: DRAFT }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {},
    warnings: [],
  } as unknown as GenerateResult;

  it("returns the generated text unchanged on allow and records the decision in providerMetadata", async () => {
    const { fetch, calls, waitForCall } = fetchMock([
      () => jsonResponse(200, decisionView({ decision: "allow" })),
      () => jsonResponse(201, decisionView({ decision: "allow" })),
    ]);
    const govern = makeClient(fetch);
    const middleware = withGovern({ govern, channel: "web_chat", audience: "patient" });
    const result = await middleware.wrapGenerate!({
      doGenerate: async () => generateResult,
      doStream: async () => ({ stream: streamOf([]) }),
      params,
      model: {} as WrapGenerateArgs["model"],
    });
    expect(textOf(result.content)).toBe(DRAFT);
    expect(result.providerMetadata?.[PROVIDER_METADATA_KEY]).toMatchObject({ decision: "allow", held: false, degraded: false });
    expect(calls[0]!.json).toMatchObject({ conversation_id: "conv-1", turn_id: "turn-1", content: DRAFT });
    await waitForCall("outcome");
    expect(calls[1]!.url.pathname).toContain("/outcome");
    expect(calls[1]!.text).not.toContain(DRAFT);
  });

  it("replaces the content with the hold message on hold", async () => {
    const { fetch } = fetchMock([
      () => jsonResponse(200, decisionView({ decision: "hold", reasons: ["prohibited_claim", "held_for_review"] })),
      () => jsonResponse(201, decisionView({ decision: "hold" })),
    ]);
    const govern = makeClient(fetch);
    const decisions: string[] = [];
    const middleware = withGovern({
      govern,
      channel: "web_chat",
      audience: "patient",
      onDecision: (info) => decisions.push(info.reply.decision),
    });
    const result = await middleware.wrapGenerate!({
      doGenerate: async () => generateResult,
      doStream: async () => ({ stream: streamOf([]) }),
      params,
      model: {} as WrapGenerateArgs["model"],
    });
    expect(result.content).toEqual([{ type: "text", text: HOLD }]);
    expect(textOf(result.content)).not.toContain("cures");
    expect(result.providerMetadata?.[PROVIDER_METADATA_KEY]).toMatchObject({ decision: "hold", held: true, reasons: ["prohibited_claim", "held_for_review"] });
    expect(decisions).toEqual(["hold"]);
  });

  it("hands over the holding line on a hold for the hand-off pause, on every channel, and reports it released", async () => {
    for (const channel of ["web_chat", "app_message", "voice", "sms", "email"] as const) {
      const paused = decisionView({ decision: "hold", channel, reasons: ["automation_paused"], send_holding_line: true, show_hold_text: false, automation_paused: true });
      const { fetch, waitForCall } = fetchMock([() => jsonResponse(200, paused), () => jsonResponse(201, paused)]);
      const middleware = withGovern({ govern: makeClient(fetch), channel, audience: "patient" });
      const result = await middleware.wrapGenerate!({
        doGenerate: async () => generateResult,
        doStream: async () => ({ stream: streamOf([]) }),
        params,
        model: {} as WrapGenerateArgs["model"],
      });
      expect(textOf(result.content), channel).toBe(HOLD);
      expect(result.providerMetadata?.[PROVIDER_METADATA_KEY], channel).toMatchObject({ held: true, sendHoldingLine: true, showHoldText: true, reasons: ["automation_paused"] });
      const report = await waitForCall("outcome");
      expect(report.json, channel).toEqual({ kind: "released", at: expect.any(String), content_hash: await sha256Hex(HOLD) });
    }
  });

  it("a replayed paused turn in session hands over the holding line again, and reports nothing the second time", async () => {
    const paused = decisionView({ decision: "hold", reasons: ["automation_paused"], send_holding_line: true, show_hold_text: false, automation_paused: true });
    const replayed = { ...paused, outcome: outcomeTrail() };
    const { fetch, calls, waitForCall } = fetchMock([() => jsonResponse(200, paused), () => jsonResponse(201, paused), () => jsonResponse(200, replayed)]);
    const middleware = withGovern({ govern: makeClient(fetch), channel: "web_chat", audience: "patient" });
    const call = () =>
      middleware.wrapGenerate!({
        doGenerate: async () => generateResult,
        doStream: async () => ({ stream: streamOf([]) }),
        params,
        model: {} as WrapGenerateArgs["model"],
      });
    const first = await call();
    await waitForCall("outcome");
    const second = await call();
    await tick();
    expect([textOf(first.content), textOf(second.content)]).toEqual([HOLD, HOLD]);
    expect(calls.filter((c) => c.url.pathname.endsWith("/outcome"))).toHaveLength(1);
  });

  it("requires a conversation id from the options or providerOptions", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView()));
    const middleware = withGovern({ govern: makeClient(fetch), channel: "web_chat", audience: "patient" });
    await expect(
      middleware.wrapGenerate!({
        doGenerate: async () => generateResult,
        doStream: async () => ({ stream: streamOf([]) }),
        params: { prompt: [] } as unknown as LanguageModelCallOptions,
        model: {} as WrapGenerateArgs["model"],
      }),
    ).rejects.toBeInstanceOf(GovernConfigError);
  });

  it("refuses a patientRef the API would refuse before the model runs, naming where it came from", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    const govern = makeClient(fetch);
    let modelRan = 0;
    const perCall = (patientRef: unknown) =>
      ({ prompt: [], providerOptions: { anybioGovern: { conversationId: "conv-1", turnId: "turn-1", patientRef } } }) as unknown as LanguageModelCallOptions;
    const cases = [
      { middleware: withGovern({ govern, channel: "web_chat", audience: "patient", patientRef: "pt\n1" }), params, message: /^withGovern: `patientRef` must not contain control characters/ },
      { middleware: withGovern({ govern, channel: "web_chat", audience: "patient" }), params: perCall("p".repeat(257)), message: /^withGovern: `providerOptions\.anybioGovern\.patientRef` must be at most 256 characters/ },
      // JSON allows a number there; it is refused, not dropped, so the turn is never evaluated without its patient.
      { middleware: withGovern({ govern, channel: "web_chat", audience: "patient" }), params: perCall(4217), message: /^withGovern: `providerOptions\.anybioGovern\.patientRef` is required and must be a non-empty string/ },
    ];
    const failure = (run: PromiseLike<unknown>) => Promise.resolve(run).then(() => undefined, (e: unknown) => e);
    for (const { middleware, params: callParams, message } of cases) {
      const generated = await failure(
        middleware.wrapGenerate!({
          doGenerate: async () => (modelRan++, generateResult),
          doStream: async () => (modelRan++, { stream: streamOf([]) }),
          params: callParams,
          model: {} as WrapGenerateArgs["model"],
        }),
      );
      const streamed = await failure(
        middleware.wrapStream!({
          doGenerate: unusedGenerate,
          doStream: async () => (modelRan++, { stream: streamOf(sourceParts([DRAFT])) }),
          params: callParams,
          model: {} as WrapStreamArgs["model"],
        }),
      );
      for (const error of [generated, streamed]) {
        expect(error).toBeInstanceOf(GovernConfigError);
        expect((error as Error).message).toMatch(message);
      }
    }
    expect([modelRan, calls.length]).toEqual([0, 0]);
  });

  /** A generate call with these per-call options: what it threw, and whether the model ran. */
  async function generateWith(anybioGovern: Record<string, unknown>): Promise<{ error: unknown; modelRan: boolean; requests: number; sent: unknown[] }> {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    let modelRan = false;
    const middleware = withGovern({ govern: makeClient(fetch), channel: "web_chat", audience: "patient" });
    const error = await Promise.resolve(
      middleware.wrapGenerate!({
        doGenerate: async () => ((modelRan = true), generateResult),
        doStream: async () => ({ stream: streamOf([]) }),
        params: { prompt: [], providerOptions: { anybioGovern } } as unknown as LanguageModelCallOptions,
        model: {} as WrapGenerateArgs["model"],
      }),
    ).then(() => undefined, (e: unknown) => e);
    return { error, modelRan, requests: calls.length, sent: calls.map((call) => call.json) };
  }

  it("refuses a per-call conversationId that is not a string before the model runs, where it was dropped", async () => {
    // JSON allows a number there. Dropped, the call failed for want of a conversation id, or took the option's.
    const { error, modelRan, requests } = await generateWith({ conversationId: 4217, turnId: "turn-1" });
    expect(error).toBeInstanceOf(GovernConfigError);
    expect((error as Error).message).toMatch(/^withGovern: `providerOptions\.anybioGovern\.conversationId` is required and must be a non-empty string/);
    expect([modelRan, requests]).toEqual([false, 0]);
  });

  it("refuses a per-call turnId that is not a string before the model runs, where a random id took its place", async () => {
    // A random turn id in its place made the caller's retry a new turn, not a replay.
    const { error, modelRan, requests } = await generateWith({ conversationId: "conv-1", turnId: 4217 });
    expect(error).toBeInstanceOf(GovernConfigError);
    expect((error as Error).message).toMatch(/^withGovern: `providerOptions\.anybioGovern\.turnId` is required and must be a non-empty string/);
    expect([modelRan, requests]).toEqual([false, 0]);
  });

  it("refuses a per-call conversationId of 0 under its own name, not as a missing one", async () => {
    const { error, modelRan, requests } = await generateWith({ conversationId: 0, turnId: "turn-1" });
    expect(error).toBeInstanceOf(GovernConfigError);
    expect((error as Error).message).toMatch(/^withGovern: `providerOptions\.anybioGovern\.conversationId` is required and must be a non-empty string/);
    expect([modelRan, requests]).toEqual([false, 0]);
  });

  it("reads a per-call null as none: the none-given message when nothing else names a conversation, a generated turn id, no patient", async () => {
    const missing = await generateWith({ conversationId: null, turnId: "turn-1" });
    expect(missing.error).toBeInstanceOf(GovernConfigError);
    expect((missing.error as Error).message).toMatch(/^withGovern: a conversationId is required/);
    expect([missing.modelRan, missing.requests]).toEqual([false, 0]);
    const none = await generateWith({ conversationId: "conv-1", turnId: null, patientRef: null });
    expect(none.error).toBeUndefined();
    expect(none.sent[0]).toMatchObject({ conversation_id: "conv-1", turn_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(none.sent[0]).not.toHaveProperty("patient_ref");
  });

  it("types a per-call conversationId, turnId and patientRef as a string or null", () => {
    expectTypeOf<GovernCallOptions["conversationId"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<GovernCallOptions["turnId"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<GovernCallOptions["patientRef"]>().toEqualTypeOf<string | null | undefined>();
  });
});

describe("anybioGovern middleware: wrapStream", () => {
  async function wrap(
    middleware: ReturnType<typeof withGovern>,
    parts: StreamPart[],
    callParams: LanguageModelCallOptions = params,
  ): Promise<ReadableStream<StreamPart>> {
    const result = await middleware.wrapStream!({
      doStream: async () => ({ stream: streamOf(parts) }),
      doGenerate: unusedGenerate,
      params: callParams,
      model: {} as WrapStreamArgs["model"],
    });
    return result.stream;
  }

  it("emits no chunk to a patient audience before the decision, then the hold message instead of the draft", async () => {
    const evaluate = deferred<Response>();
    const { fetch, calls, waitForCall } = fetchMock([() => evaluate.promise, () => jsonResponse(201, decisionView({ decision: "hold" }))]);
    const govern = makeClient(fetch);
    const middleware = withGovern({ govern, channel: "web_chat", audience: "patient" });
    const stream = await wrap(middleware, sourceParts(["Good news: this program cures ", "high blood pressure."]));

    const reader = stream.getReader();
    let firstChunk: ReadableStreamReadResult<StreamPart> | undefined;
    const firstRead = reader.read().then((chunk) => {
      firstChunk = chunk;
      return chunk;
    });
    await waitForCall("evaluate");
    // Microtasks settle: nothing may have been released before the decision.
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe("/api/v1/govern/evaluate");
    expect(calls[0]!.json).toMatchObject({ content: "Good news: this program cures high blood pressure." });
    expect(firstChunk).toBeUndefined();

    evaluate.resolve(jsonResponse(200, decisionView({ decision: "hold" })));
    const first = await firstRead;
    expect(first.done).toBe(false);
    expect(first.value?.type).toBe("stream-start");
    const rest: StreamPart[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest.push(value);
    }
    const deltas = rest.filter((p): p is Extract<StreamPart, { type: "text-delta" }> => p.type === "text-delta");
    expect(deltas.map((d) => d.delta).join("")).toBe(HOLD);
    expect(JSON.stringify(rest)).not.toContain("cures");
    const finish = rest.find((p) => p.type === "finish") as Extract<StreamPart, { type: "finish" }>;
    expect(finish.providerMetadata?.[PROVIDER_METADATA_KEY]).toMatchObject({ decision: "hold", held: true });
    await waitForCall("outcome");
    expect(calls[1]!.url.pathname).toContain("/outcome");
  });

  it("releases the holding line on a hold for the hand-off pause, on every channel, and reports it released", async () => {
    for (const channel of ["web_chat", "app_message", "voice", "sms", "email"] as const) {
      const paused = decisionView({ decision: "hold", channel, reasons: ["automation_paused"], send_holding_line: true, show_hold_text: false, automation_paused: true });
      const { fetch, waitForCall } = fetchMock([() => jsonResponse(200, paused), () => jsonResponse(201, paused)]);
      const middleware = withGovern({ govern: makeClient(fetch), channel, audience: "patient" });
      const parts = await collect(await wrap(middleware, sourceParts(["Good news: this program cures ", "high blood pressure."])));
      const deltas = parts.filter((p): p is Extract<StreamPart, { type: "text-delta" }> => p.type === "text-delta");
      expect(deltas.map((d) => d.delta).join(""), channel).toBe(HOLD);
      expect(JSON.stringify(parts), channel).not.toContain("cures");
      const report = await waitForCall("outcome");
      expect(report.json, channel).toEqual({ kind: "released", at: expect.any(String), content_hash: await sha256Hex(HOLD) });
    }
  });

  it("replays the original parts for a patient audience on allow", async () => {
    const { fetch } = fetchMock([
      () => jsonResponse(200, decisionView({ decision: "allow" })),
      () => jsonResponse(201, decisionView({ decision: "allow" })),
    ]);
    const govern = makeClient(fetch);
    const middleware = withGovern({ govern, channel: "web_chat", audience: "patient" });
    const parts = sourceParts(["Hello ", "there."]);
    const out = await collect(await wrap(middleware, parts));
    expect(out.map((p) => p.type)).toEqual(parts.map((p) => p.type));
    const deltas = out.filter((p): p is Extract<StreamPart, { type: "text-delta" }> => p.type === "text-delta");
    expect(deltas.map((d) => d.delta)).toEqual(["Hello ", "there."]);
  });

  it("passes a stream with no text through without evaluating", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    const middleware = withGovern({ govern: makeClient(fetch), channel: "web_chat", audience: "patient" });
    const parts: StreamPart[] = [{ type: "stream-start", warnings: [] } as StreamPart, finishPart];
    const out = await collect(await wrap(middleware, parts));
    expect(out).toHaveLength(2);
    expect(calls).toHaveLength(0);
  });

  it("returns the hold message when the API is unreachable in enforce (fail closed)", async () => {
    const { fetch } = fetchMock(() => {
      throw new TypeError("fetch failed");
    });
    const govern = makeClient(fetch, { maxRetries: 0 });
    const middleware = withGovern({ govern, channel: "web_chat", audience: "patient" });
    const out = await collect(await wrap(middleware, sourceParts(["draft"])));
    const deltas = out.filter((p): p is Extract<StreamPart, { type: "text-delta" }> => p.type === "text-delta");
    expect(deltas.map((d) => d.delta).join("")).toBe(HOLD);
    const finish = out.find((p) => p.type === "finish") as Extract<StreamPart, { type: "finish" }>;
    expect(finish.providerMetadata?.[PROVIDER_METADATA_KEY]).toMatchObject({ degraded: true, decision: "hold" });
  });

  it("streams a clinician audience through at once and evaluates after the end", async () => {
    const evaluate = deferred<Response>();
    const { fetch, calls, waitForCall } = fetchMock([() => evaluate.promise, () => jsonResponse(201, decisionView({ audience: "clinician" }))]);
    const govern = makeClient(fetch);
    const middleware = withGovern({ govern, channel: "web_chat", audience: "clinician" });
    const stream = await wrap(middleware, sourceParts(["Part one. ", "Part two."]));
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.value?.type).toBe("stream-start");
    expect(calls).toHaveLength(0);
    const rest: StreamPart[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest.push(value);
    }
    const deltas = rest.filter((p): p is Extract<StreamPart, { type: "text-delta" }> => p.type === "text-delta");
    expect(deltas.map((d) => d.delta)).toEqual(["Part one. ", "Part two."]);
    await waitForCall("evaluate");
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.json).toMatchObject({ audience: "clinician", content: "Part one. Part two." });
    evaluate.resolve(jsonResponse(200, decisionView({ audience: "clinician", decision: "allow" })));
    await waitForCall("outcome");
    expect(calls[1]!.url.pathname).toContain("/outcome");
    expect(calls[1]!.json).toEqual({ kind: "released", at: expect.any(String), content_hash: await sha256Hex("Part one. Part two.") });
  });
});

describe("anybioGovern middleware: the patient closes the tab", () => {
  /** A provider stream this test drives by hand, recording how it was cancelled. */
  function controlledSource() {
    let controller!: ReadableStreamDefaultController<StreamPart>;
    const cancelReasons: unknown[] = [];
    const stream = new ReadableStream<StreamPart>({
      start(c) {
        controller = c;
      },
      cancel(reason) {
        cancelReasons.push(reason);
      },
    });
    return { stream, enqueue: (part: StreamPart) => controller.enqueue(part), cancelReasons };
  }

  async function wrapStream(
    middleware: ReturnType<typeof withGovern>,
    stream: ReadableStream<StreamPart>,
  ): Promise<ReadableStream<StreamPart>> {
    const result = await middleware.wrapStream!({
      doStream: async () => ({ stream }),
      doGenerate: unusedGenerate,
      params,
      model: {} as WrapStreamArgs["model"],
    });
    return result.stream;
  }

  it("cancels the provider's stream mid-buffer instead of rejecting, and evaluates nothing", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView({ decision: "allow" })));
    const middleware = withGovern({ govern: makeClient(fetch), channel: "web_chat", audience: "patient" });
    const source = controlledSource();
    const reader = (await wrapStream(middleware, source.stream)).getReader();
    const pendingRead = reader.read();
    source.enqueue({ type: "text-start", id: "t" });
    source.enqueue({ type: "text-delta", id: "t", delta: "Good news: this program cures " });
    await tick();

    // The runtime cancels the response stream. Nothing may reject here, and
    // the provider must stop generating, and not bill a closed tab.
    await expect(reader.cancel("patient left")).resolves.toBeUndefined();
    expect(source.cancelReasons).toEqual(["patient left"]);
    await expect(pendingRead).resolves.toMatchObject({ done: true });
    expect(calls).toHaveLength(0);
  });

  it("does not enqueue on the closed controller when the decision lands after the cancel", async () => {
    const evaluate = deferred<Response>();
    const { fetch, calls, waitForCall } = fetchMock([() => evaluate.promise, () => jsonResponse(201, decisionView())]);
    const middleware = withGovern({ govern: makeClient(fetch), channel: "web_chat", audience: "patient" });
    const stream = await wrapStream(middleware, streamOf(sourceParts(["Good news: this program cures ", "high blood pressure."])));
    const reader = stream.getReader();
    void reader.read();
    await waitForCall("evaluate");
    await tick();
    expect(calls).toHaveLength(1);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await reader.cancel("patient left");
      evaluate.resolve(jsonResponse(200, decisionView({ decision: "allow" })));
      await tick(5);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    // An unhandled rejection here ends the Node process, taking
    // every other in-flight gated turn with it.
    expect(unhandled).toEqual([]);
  });

  it("records a cancelled turn as discarded, cancelled: nothing reached the patient", async () => {
    const evaluate = deferred<Response>();
    const { fetch, calls, waitForCall } = fetchMock([() => evaluate.promise, () => jsonResponse(201, decisionView())]);
    const middleware = withGovern({ govern: makeClient(fetch), channel: "web_chat", audience: "patient" });
    const stream = await wrapStream(middleware, streamOf(sourceParts(["Good news."])));
    const reader = stream.getReader();
    void reader.read();
    await waitForCall("evaluate");
    await reader.cancel("patient left");
    evaluate.resolve(jsonResponse(200, decisionView({ decision: "allow" })));
    await waitForCall("outcome");
    await tick();
    const outcomes = calls.filter((c) => c.url.pathname.endsWith("/outcome"));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.json).toEqual({ kind: "discarded", reason: "cancelled", at: expect.any(String) });
  });

  it("a throwing onDecision cannot stall the stream or escape as an unhandled rejection", async () => {
    const { fetch } = fetchMock([
      () => jsonResponse(200, decisionView({ decision: "allow" })),
      () => jsonResponse(201, decisionView({ decision: "allow" })),
    ]);
    const errors: unknown[] = [];
    const middleware = withGovern({
      govern: makeClient(fetch),
      channel: "web_chat",
      audience: "patient",
      onDecision: () => {
        throw new Error("the caller's decision hook is broken");
      },
      onError: (error) => errors.push(error),
    });
    const out = await collect(await wrapStream(middleware, streamOf(sourceParts(["Hello ", "there."]))));
    expect(out.map((p) => p.type)).toContain("finish");
    expect(errors).toHaveLength(1);
  });
});

describe("the safety branch is the verdict, not a string comparison", () => {
  // A hold message a model could plausibly produce word for word. Comparing
  // the reply against the draft then reads a held turn as an allow and replays
  // the original content, tool calls and all.
  const ECHO = "A person from the care team will review this and follow up with you shortly.";

  const withToolCall = {
    content: [
      { type: "text", text: ECHO },
      { type: "tool-call", toolCallId: "call-1", toolName: "schedule_appointment", input: "{}" },
    ],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {},
    warnings: [],
  } as unknown as GenerateResult;

  it("wrapGenerate drops the tool call on a hold whose message matches the draft", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView({ decision: "hold" })));
    const middleware = withGovern({
      govern: makeClient(fetch, { holdMessage: ECHO }),
      channel: "web_chat",
      audience: "patient",
      reportOutcome: false,
    });
    const result = await middleware.wrapGenerate!({
      doGenerate: async () => withToolCall,
      doStream: async () => ({ stream: streamOf([]) }),
      params,
      model: {} as WrapGenerateArgs["model"],
    });
    expect(result.content).toEqual([{ type: "text", text: ECHO }]);
    expect(JSON.stringify(result.content)).not.toContain("schedule_appointment");
    expect(result.providerMetadata?.[PROVIDER_METADATA_KEY]).toMatchObject({ held: true, decision: "hold" });
  });

  it("wrapStream drops the tool-call parts on the same hold", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView({ decision: "hold" })));
    const middleware = withGovern({
      govern: makeClient(fetch, { holdMessage: ECHO }),
      channel: "web_chat",
      audience: "patient",
      reportOutcome: false,
    });
    const parts: StreamPart[] = [
      { type: "stream-start", warnings: [] } as StreamPart,
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: ECHO },
      { type: "text-end", id: "t" },
      { type: "tool-call", toolCallId: "call-1", toolName: "schedule_appointment", input: "{}" } as unknown as StreamPart,
      finishPart,
    ];
    const result = await middleware.wrapStream!({
      doStream: async () => ({ stream: streamOf(parts) }),
      doGenerate: unusedGenerate,
      params,
      model: {} as WrapStreamArgs["model"],
    });
    const out = await collect(result.stream);
    expect(out.map((p) => p.type)).not.toContain("tool-call");
    expect(JSON.stringify(out)).not.toContain("schedule_appointment");
    const finish = out.find((p) => p.type === "finish") as Extract<StreamPart, { type: "finish" }>;
    expect(finish.providerMetadata?.[PROVIDER_METADATA_KEY]).toMatchObject({ held: true });
  });

  it("still delivers a clinician substitution, which is an allow with different text", async () => {
    const { fetch } = fetchMock(() =>
      jsonResponse(200, decisionView({ audience: "clinician", decision: "allow", deliverable_content: "substituted wording" })),
    );
    const middleware = withGovern({
      govern: makeClient(fetch),
      channel: "web_chat",
      audience: "clinician",
      reportOutcome: false,
    });
    const result = await middleware.wrapGenerate!({
      doGenerate: async () =>
        ({ ...withToolCall, content: [{ type: "text", text: DRAFT }] }) as unknown as GenerateResult,
      doStream: async () => ({ stream: streamOf([]) }),
      params,
      model: {} as WrapGenerateArgs["model"],
    });
    expect(textOf(result.content)).toBe("substituted wording");
  });
});
