import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatGeneration } from "@langchain/core/outputs";
import { RunnableLambda } from "@langchain/core/runnables";
import { describe, expect, expectTypeOf, it } from "vitest";

import { sha256Hex } from "../src/crypto";
import { GovernConfigError } from "../src/errors";
import { GovernCallbackHandler, RESPONSE_METADATA_KEY, governed, type GovernConfigurable, type GovernedOptions } from "../src/langchain";
import { DRAFT, HOLD, decisionView, fetchMock, jsonResponse, makeClient } from "./helpers";

const model = RunnableLambda.from(async (_input: string) => new AIMessage(DRAFT));

/**
 * Read the text off whatever the wrapper returned. The adapter's own
 * `draftOf` is internal and stays that way; a test reaching for it was how it
 * came to be exported.
 */
function textOf(output: unknown): string {
  return typeof output === "string" ? output : (output as BaseMessage).text;
}

describe("governed", () => {
  it("returns the original AIMessage on allow", async () => {
    const { fetch, calls, waitForCall } = fetchMock([
      () => jsonResponse(200, decisionView({ decision: "allow" })),
      () => jsonResponse(201, decisionView({ decision: "allow" })),
    ]);
    const gated = governed(model, { govern: makeClient(fetch), channel: "web_chat", audience: "patient", conversationId: "conv-1" });
    const out = await gated.invoke("hello");
    expect(out).toBeInstanceOf(AIMessage);
    expect(textOf(out)).toBe(DRAFT);
    expect(calls[0]!.json).toMatchObject({ conversation_id: "conv-1", content: DRAFT, channel: "web_chat", audience: "patient" });
    expect((await waitForCall("outcome")).index).toBe(1);
  });

  it("replaces the AIMessage with the hold message on hold and records the decision in response_metadata", async () => {
    const { fetch } = fetchMock([
      () => jsonResponse(200, decisionView({ decision: "hold", reasons: ["prohibited_claim"] })),
      () => jsonResponse(201, decisionView({ decision: "hold" })),
    ]);
    const gated = governed(model, { govern: makeClient(fetch), channel: "web_chat", audience: "patient", conversationId: "conv-1" });
    const out = await gated.invoke("hello");
    expect(out).toBeInstanceOf(AIMessage);
    expect(textOf(out)).toBe(HOLD);
    expect(textOf(out)).not.toContain("cures");
    expect(out.response_metadata[RESPONSE_METADATA_KEY]).toMatchObject({ decision: "hold", held: true, reasons: ["prohibited_claim"] });
  });

  it("returns the holding line on a hold for the hand-off pause, message and string outputs, and reports it released", async () => {
    const stringModel = RunnableLambda.from(async (_input: string) => DRAFT);
    for (const channel of ["web_chat", "app_message", "voice", "sms", "email"] as const) {
      const paused = decisionView({ decision: "hold", channel, reasons: ["automation_paused"], send_holding_line: true, show_hold_text: false, automation_paused: true });
      const message = fetchMock([() => jsonResponse(200, paused), () => jsonResponse(201, paused)]);
      const out = await governed(model, { govern: makeClient(message.fetch), channel, audience: "patient", conversationId: "conv-1" }).invoke("hello");
      expect(out, channel).toBeInstanceOf(AIMessage);
      expect(textOf(out), channel).toBe(HOLD);
      expect(out.response_metadata[RESPONSE_METADATA_KEY], channel).toMatchObject({ held: true, send_holding_line: true, show_hold_text: true });
      expect((await message.waitForCall("outcome")).json, channel).toEqual({ kind: "released", at: expect.any(String), content_hash: await sha256Hex(HOLD) });

      const text = fetchMock([() => jsonResponse(200, paused), () => jsonResponse(201, paused)]);
      const reply = await governed(stringModel, { govern: makeClient(text.fetch), channel, audience: "patient", conversationId: "conv-1" }).invoke("hello");
      expect(reply, channel).toBe(HOLD);
      expect((await text.waitForCall("outcome")).json, channel).toEqual({ kind: "released", at: expect.any(String), content_hash: await sha256Hex(HOLD) });
    }
  });

  it("gates string outputs too", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView({ decision: "block" })));
    const stringModel = RunnableLambda.from(async (_input: string) => DRAFT);
    const gated = governed(stringModel, { govern: makeClient(fetch), channel: "web_chat", audience: "patient", conversationId: "conv-1", reportOutcome: false });
    expect(await gated.invoke("hello")).toBe(HOLD);
    // Outbound, with no holding line owed: the string comes back empty.
    const outbound = governed(stringModel, { govern: makeClient(fetch), channel: "sms", audience: "patient", conversationId: "conv-1", reportOutcome: false });
    expect(await outbound.invoke("hello")).toBe("");
  });

  it("reads the conversation id from configurable.anybioGovern or configurable.thread_id", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    const gated = governed(model, { govern: makeClient(fetch), channel: "web_chat", audience: "patient", reportOutcome: false });
    await gated.invoke("hello", { configurable: { anybioGovern: { conversationId: "conv-a", turnId: "turn-a" } } });
    expect(calls[0]!.json).toMatchObject({ conversation_id: "conv-a", turn_id: "turn-a" });
    await gated.invoke("hello", { configurable: { thread_id: "thread-9" } });
    expect(calls[1]!.json).toMatchObject({ conversation_id: "thread-9" });
    await expect(gated.invoke("hello")).rejects.toBeInstanceOf(GovernConfigError);
  });

  it("refuses a patientRef the API would refuse before the model runs, naming where it came from; the callback handler reports it to onError", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    const govern = makeClient(fetch);
    let modelRan = 0;
    const counted = RunnableLambda.from(async (_input: string) => (modelRan++, new AIMessage(DRAFT)));
    const fromOption = await governed(counted, { govern, channel: "web_chat", audience: "patient", conversationId: "conv-1", patientRef: "pt\n1" })
      .invoke("hello")
      .catch((e: unknown) => e);
    const perCall = await governed(counted, { govern, channel: "web_chat", audience: "patient", conversationId: "conv-1" })
      .invoke("hello", { configurable: { anybioGovern: { patientRef: "p".repeat(257) } } })
      .catch((e: unknown) => e);
    expect(fromOption).toBeInstanceOf(GovernConfigError);
    expect((fromOption as Error).message).toMatch(/^@anybio\/govern\/langchain: `patientRef` must not contain control characters/);
    expect(perCall).toBeInstanceOf(GovernConfigError);
    expect((perCall as Error).message).toMatch(/^@anybio\/govern\/langchain: `configurable\.anybioGovern\.patientRef` must be at most 256 characters/);
    expect([modelRan, calls.length]).toEqual([0, 0]);
    // The handler runs after the model: the same option reaches onError, as any refused evaluation does.
    const failures: unknown[] = [];
    const handler = new GovernCallbackHandler({ govern, channel: "web_chat", audience: "patient", conversationId: "conv-1", patientRef: "pt\n1", onError: (e) => failures.push(e) });
    await handler.handleLLMEnd({ generations: [[{ text: DRAFT }]] }, "run-1");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(GovernConfigError);
    expect(calls).toHaveLength(0);
  });

  /**
   * A `governed` call with these per-call options, and the ids in `options`
   * and the other `configurable` keys when given: what it threw, whether the
   * model ran, and how many requests went out.
   */
  async function invokeWith(
    anybioGovern: Record<string, unknown>,
    extra: { options?: Pick<GovernedOptions, "conversationId" | "turnId">; configurable?: Record<string, unknown> } = {},
  ): Promise<{ error: unknown; modelRan: boolean; requests: number; sent: unknown[] }> {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    let modelRan = false;
    const counted = RunnableLambda.from(async (_input: string) => ((modelRan = true), new AIMessage(DRAFT)));
    const error = await governed(counted, { govern: makeClient(fetch), channel: "web_chat", audience: "patient", reportOutcome: false, ...extra.options })
      .invoke("hello", { configurable: { ...extra.configurable, anybioGovern } })
      .then(() => undefined, (e: unknown) => e);
    return { error, modelRan, requests: calls.length, sent: calls.map((call) => call.json) };
  }

  it("refuses a per-call conversationId that is not a string before the model runs, naming where it came from", async () => {
    // Handed to `guard`, it was refused only after the model had run.
    const { error, modelRan, requests } = await invokeWith({ conversationId: 4217, turnId: "turn-1" });
    expect(error).toBeInstanceOf(GovernConfigError);
    expect((error as Error).message).toMatch(/^@anybio\/govern\/langchain: `configurable\.anybioGovern\.conversationId` is required and must be a non-empty string/);
    expect([modelRan, requests]).toEqual([false, 0]);
  });

  it("refuses a per-call turnId that is not a string before the model runs, naming where it came from", async () => {
    const { error, modelRan, requests } = await invokeWith({ conversationId: "conv-1", turnId: 4217 });
    expect(error).toBeInstanceOf(GovernConfigError);
    expect((error as Error).message).toMatch(/^@anybio\/govern\/langchain: `configurable\.anybioGovern\.turnId` is required and must be a non-empty string/);
    expect([modelRan, requests]).toEqual([false, 0]);
  });

  it("refuses a per-call conversationId of 0 under its own name, not as a missing one, with a thread_id beside it", async () => {
    const { error, modelRan, requests } = await invokeWith({ conversationId: 0, turnId: "turn-1" }, { configurable: { thread_id: "thread-9" } });
    expect(error).toBeInstanceOf(GovernConfigError);
    expect((error as Error).message).toMatch(/^@anybio\/govern\/langchain: `configurable\.anybioGovern\.conversationId` is required and must be a non-empty string/);
    expect([modelRan, requests]).toEqual([false, 0]);
  });

  it("names the source of a refused id: the option, the call or thread_id for the conversation, the option for a turn id", async () => {
    const cases = [
      { options: { conversationId: "  " }, configurable: { thread_id: "thread-9" }, message: /^@anybio\/govern\/langchain: `conversationId` is required and must be a non-empty string/ },
      { options: { conversationId: "" }, configurable: { thread_id: "thread-9" }, message: /^@anybio\/govern\/langchain: `conversationId` is required and must be a non-empty string/ },
      { options: {}, configurable: { thread_id: "  " }, message: /^@anybio\/govern\/langchain: `configurable\.thread_id` is required and must be a non-empty string/ },
      { options: { conversationId: "conv-1", turnId: "govern:turn-1" }, configurable: {}, message: /^@anybio\/govern\/langchain: `turnId` must not start with "govern:"/ },
    ];
    for (const { options, configurable, message } of cases) {
      const { error, modelRan, requests } = await invokeWith({}, { options, configurable });
      expect(error, JSON.stringify(options)).toBeInstanceOf(GovernConfigError);
      expect((error as Error).message).toMatch(message);
      expect([modelRan, requests], JSON.stringify(options)).toEqual([false, 0]);
    }
  });

  it("refuses a per-call patientRef that is not a string before the model runs, naming where it came from", async () => {
    const { error, modelRan, requests } = await invokeWith({ conversationId: "conv-1", patientRef: 4217 });
    expect(error).toBeInstanceOf(GovernConfigError);
    expect((error as Error).message).toMatch(/^@anybio\/govern\/langchain: `configurable\.anybioGovern\.patientRef` is required and must be a non-empty string/);
    expect([modelRan, requests]).toEqual([false, 0]);
  });

  it("gives the none-given message when nothing names a conversation, a thread_id that is not a string included", async () => {
    const { error, modelRan, requests } = await invokeWith({}, { configurable: { thread_id: 7 } });
    expect(error).toBeInstanceOf(GovernConfigError);
    expect((error as Error).message).toMatch(/^@anybio\/govern\/langchain: a conversationId is required/);
    expect([modelRan, requests]).toEqual([false, 0]);
  });

  it("reads a per-call null as none: the next source, or the none-given message when nothing remains", async () => {
    const missing = await invokeWith({ conversationId: null });
    expect(missing.error).toBeInstanceOf(GovernConfigError);
    expect((missing.error as Error).message).toMatch(/^@anybio\/govern\/langchain: a conversationId is required/);
    expect([missing.modelRan, missing.requests]).toEqual([false, 0]);
    const fallen = await invokeWith({ conversationId: null, turnId: null, patientRef: null }, { configurable: { thread_id: "thread-9" } });
    expect(fallen.error).toBeUndefined();
    expect(fallen.sent[0]).toMatchObject({ conversation_id: "thread-9", turn_id: expect.any(String) });
    expect(fallen.sent[0]).not.toHaveProperty("patient_ref");
  });

  it("types a per-call conversationId, turnId and patientRef as a string or null", () => {
    expectTypeOf<GovernConfigurable["conversationId"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<GovernConfigurable["turnId"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<GovernConfigurable["patientRef"]>().toEqualTypeOf<string | null | undefined>();
  });

  it("stream() yields one gated chunk after the decision", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView({ decision: "hold" })));
    const gated = governed(model, { govern: makeClient(fetch), channel: "web_chat", audience: "patient", conversationId: "conv-1", reportOutcome: false });
    const chunks: unknown[] = [];
    for await (const chunk of await gated.stream("hello")) chunks.push(chunk);
    expect(chunks).toHaveLength(1);
    expect(textOf(chunks[0])).toBe(HOLD);
  });
});

describe("GovernCallbackHandler", () => {
  it("gives the none-given message when its options name no conversation, as a rejection of handleLLMEnd, not through onError", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(202, decisionView({ mode: "observe", status: "pending" })));
    const failures: unknown[] = [];
    const handler = new GovernCallbackHandler({ govern: makeClient(fetch), channel: "web_chat", audience: "patient", onError: (e) => failures.push(e) });
    const error = await handler.handleLLMEnd({ generations: [[{ text: DRAFT }]] }, "run-1").then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(GovernConfigError);
    // The handler receives no call config, so the message names no per-call route.
    expect((error as Error).message).toBe("@anybio/govern/langchain: a conversationId is required. Pass `conversationId` in the handler's options.");
    expect([failures.length, calls.length]).toEqual([0, 0]);
  });

  it("records a decision for each generation using the run id as the turn id, and reports nothing by default", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(202, decisionView({ mode: "observe", status: "pending" })));
    const seen: string[] = [];
    const handler = new GovernCallbackHandler({
      govern: makeClient(fetch),
      channel: "web_chat",
      audience: "patient",
      conversationId: "conv-1",
      onDecision: ({ decision }) => seen.push(decision.mode),
    });
    await handler.handleLLMEnd({ generations: [[{ text: DRAFT }]] }, "run-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.json).toMatchObject({ conversation_id: "conv-1", turn_id: "run-1", content: DRAFT });
    expect(seen).toEqual(["observe"]);
  });

  it("reads the text from a chat generation's message when text is empty", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    const handler = new GovernCallbackHandler({ govern: makeClient(fetch), channel: "web_chat", audience: "patient", conversationId: "conv-1" });
    const generation: ChatGeneration = { text: "", message: new AIMessage("from message") };
    await handler.handleLLMEnd({ generations: [[generation]] }, "run-2");
    expect(calls[0]!.json).toMatchObject({ content: "from message", turn_id: "run-2" });
  });
});

describe("governed and an output it cannot read", () => {
  // A structured-output chain is a mainstream shape, and the text inside one
  // still reaches a patient. Silence here is a customer wiring the gate
  // correctly and gating nothing.
  const structured = RunnableLambda.from(async (_input: string) => ({ answer: DRAFT, confidence: 0.9 }));
  const options = { channel: "web_chat" as const, audience: "patient" as const, conversationId: "conv-1" };

  it("refuses a structured output rather than passing it through ungated", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    const gated = governed(structured, { govern: makeClient(fetch), ...options });
    await expect(gated.invoke("hello")).rejects.toBeInstanceOf(GovernConfigError);
    expect(calls).toHaveLength(0);
  });

  it("names the shape it could not read, and never its content", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView()));
    const gated = governed(structured, { govern: makeClient(fetch), ...options });
    const error = await gated.invoke("hello").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain("object");
    expect(error?.message).not.toContain("cures");
  });

  it("passes it through only when the caller asks, and says so on the way", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    const errors: unknown[] = [];
    const gated = governed(structured, {
      govern: makeClient(fetch),
      ...options,
      ungatedOutput: "pass",
      onError: (error) => errors.push(error),
    });
    expect(await gated.invoke("hello")).toMatchObject({ answer: DRAFT });
    expect(errors[0]).toBeInstanceOf(GovernConfigError);
    expect(calls).toHaveLength(0);
  });

  it("an output with no text at all is still nothing to gate", async () => {
    const { fetch, calls } = fetchMock(() => jsonResponse(200, decisionView()));
    const empty = RunnableLambda.from(async (_input: string) => "");
    const gated = governed(empty, { govern: makeClient(fetch), ...options });
    expect(await gated.invoke("hello")).toBe("");
    expect(calls).toHaveLength(0);
  });

  it("a throwing onDecision cannot turn a hold into a thrown error", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView({ decision: "hold" })));
    const errors: unknown[] = [];
    const gated = governed(model, {
      govern: makeClient(fetch),
      ...options,
      reportOutcome: false,
      onDecision: () => {
        throw new Error("the caller's decision hook is broken");
      },
      onError: (error) => errors.push(error),
    });
    expect(textOf(await gated.invoke("hello"))).toBe(HOLD);
    expect(errors).toHaveLength(1);
  });
});

describe("governed keys the safety branch off the verdict", () => {
  const ECHO = "A person from the care team will review this and follow up with you shortly.";

  it("replaces a held message whose text matches the hold message, tool calls and all", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView({ decision: "hold" })));
    const tooled = RunnableLambda.from(
      async (_input: string) =>
        new AIMessage({
          content: ECHO,
          tool_calls: [{ name: "schedule_appointment", args: {}, id: "call-1" }],
        }),
    );
    const gated = governed(tooled, {
      govern: makeClient(fetch, { holdMessage: ECHO }),
      channel: "web_chat",
      audience: "patient",
      conversationId: "conv-1",
      reportOutcome: false,
    });
    const out = await gated.invoke("hello");
    expect(textOf(out)).toBe(ECHO);
    expect(out.tool_calls ?? []).toHaveLength(0);
    expect(out.response_metadata[RESPONSE_METADATA_KEY]).toMatchObject({ held: true, decision: "hold" });
  });
});

describe("governed returns the message class it can actually write", () => {
  it("substitutes an AIMessage for a runnable typed to another message class, and says so", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView({ decision: "hold" })));
    // A runnable whose output type is a concrete message class that is not
    // AIMessage. `replace` builds an AIMessage whatever went in: it has the
    // gate's text and the gate's metadata, and there is no general way to
    // construct a caller's subclass.
    const otherClass = RunnableLambda.from(async (_input: string) => new HumanMessage(DRAFT));
    const gated = governed(otherClass, {
      govern: makeClient(fetch),
      channel: "web_chat",
      audience: "patient",
      conversationId: "conv-1",
      reportOutcome: false,
    });
    const out = await gated.invoke("hello");
    expect(out).toBeInstanceOf(AIMessage);
    expect(out).not.toBeInstanceOf(HumanMessage);
    expect(textOf(out)).toBe(HOLD);
    // The type must carry the same news. A cast to RunOutput here told the
    // caller they still had their own class, and `out.getType()` would have
    // said "human" to anyone who believed it.
    // @ts-expect-error the declared output is HumanMessage | AIMessage, never HumanMessage alone
    const mistyped: HumanMessage = out;
    expect(mistyped.getType()).toBe("ai");
  });
});
