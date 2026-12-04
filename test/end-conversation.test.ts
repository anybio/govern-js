/**
 * `endConversation`: what it sends, how the API's answers reach the caller,
 * what it refuses before sending, and the one call per conversation a client
 * makes. Also the machine-readable `code` every API error now carries.
 */

import { describe, expect, it } from "vitest";

import { GovernAbortError, GovernApiError, GovernConfigError, GovernConflictError } from "../src/errors";
import type { ConversationEndReason, GovernEvent, Schemas } from "../src/types";
import { deferred, fetchMock, jsonResponse, makeClient, tick } from "./helpers";

const CONVERSATION = "call-7f3a";
const PATH = `/api/v1/govern/conversations/${CONVERSATION}/end`;
const AT = "2026-11-30T10:00:00Z";
const ENDED_AT = "2026-11-30T10:00:00.123Z";
const APPLICATION_ID = "5f0e1d2c-3b4a-4968-8776-655443322110";
const RECORDED_AT = "2026-11-30T10:00:01.456Z";

/** The end on record, as the API answers it on 201 and 200: the generated `ConversationEndView`. */
const endView = (reason: ConversationEndReason, endedAt: string, detail: string | null = null): Schemas["ConversationEndView"] => ({
  application_id: APPLICATION_ID,
  conversation_id: CONVERSATION,
  reason,
  ended_at: endedAt,
  recorded_at: RECORDED_AT,
  detail,
});
const recorded = (reason: ConversationEndReason = "completed", endedAt = ENDED_AT) => jsonResponse(201, endView(reason, endedAt));
const replayed = (reason: ConversationEndReason = "completed", endedAt = ENDED_AT) => jsonResponse(200, endView(reason, endedAt));
// The end route's refusals, as the API sends them: a sentence and a code, no kind.
const conflict = () => jsonResponse(409, { error: "this conversation's end is already recorded with reason 'completed'", code: "conversation_end_conflict" });
const notFound = () => jsonResponse(404, { error: "no decision of this application names this conversation", code: "conversation_not_found" });
const inFuture = () => jsonResponse(422, { error: "at must not be later than five minutes from now", code: "conversation_end_at_in_future" });

describe("endConversation: the request", () => {
  it("posts the reason, the time and the detail to the conversation's end route", async () => {
    const { fetch, calls } = fetchMock(() => recorded("error"));
    const end = await makeClient(fetch).endConversation(CONVERSATION, { reason: "error", at: AT, detail: "upstream_timeout" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.pathname).toBe(PATH);
    expect(calls[0]!.json).toEqual({ reason: "error", at: AT, detail: "upstream_timeout" });
    expect(end).toEqual({
      recorded: true,
      reason: "error",
      endedAt: ENDED_AT,
      raw: { application_id: APPLICATION_ID, conversation_id: CONVERSATION, reason: "error", ended_at: ENDED_AT, recorded_at: RECORDED_AT, detail: null },
    });
  });

  it("sends no time when none is given (the API records its own), a Date as its ISO string, and nothing for a null detail", async () => {
    const { fetch, calls } = fetchMock(() => recorded());
    const govern = makeClient(fetch);
    await govern.endConversation("a", { reason: "completed" });
    await govern.endConversation("b", { reason: "completed", at: new Date(AT), detail: null });
    await govern.endConversation("c", { reason: "completed", at: null });
    expect(calls[0]!.json).toEqual({ reason: "completed" });
    expect(calls[1]!.json).toEqual({ reason: "completed", at: "2026-11-30T10:00:00.000Z" });
    expect(calls[2]!.json).toEqual({ reason: "completed" });
  });

  it("a blank or white-space-only detail is none: the field is not sent", async () => {
    const { fetch, calls } = fetchMock(() => recorded());
    const govern = makeClient(fetch);
    const blanks = ["", "   ", "\t\n", "\u3000\u00A0", "\u0085"];
    for (const [index, detail] of blanks.entries()) {
      await govern.endConversation(`blank-${index}`, { reason: "error", at: AT, detail });
    }
    expect(calls.map((call) => call.json)).toEqual(blanks.map(() => ({ reason: "error", at: AT })));
  });

  it("a detail is checked trimmed as the API trims it and sent as given", async () => {
    const { fetch, calls } = fetchMock(() => recorded());
    const govern = makeClient(fetch);
    // A newline at either end is white space the API trims, not a control character it refuses.
    await govern.endConversation("a", { reason: "error", at: AT, detail: " close=1006\n" });
    await govern.endConversation("b", { reason: "error", at: AT, detail: ` ${"x".repeat(200)} ` });
    expect(calls.map((call) => (call.json as { detail?: string }).detail)).toEqual([" close=1006\n", ` ${"x".repeat(200)} `]);
  });

  it("percent-encodes the conversation id in the path, and sends no application id or patient field", async () => {
    const { fetch, calls } = fetchMock(() => recorded());
    await makeClient(fetch, { application: "5f0e1d2c-3b4a-4968-8776-655443322110" }).endConversation("conv/1 a", { reason: "abandoned", at: AT });
    expect(calls[0]!.url.pathname).toBe("/api/v1/govern/conversations/conv%2F1%20a/end");
    expect(Object.keys(calls[0]!.json as object).sort()).toEqual(["at", "reason"]);
  });
});

describe("endConversation: the API's answers", () => {
  it("201 is a recorded end; 200 is the same reason already on record, with the first end's time", async () => {
    const first = fetchMock(() => recorded("handed_off"));
    expect(await makeClient(first.fetch).endConversation(CONVERSATION, { reason: "handed_off", at: AT })).toMatchObject({
      recorded: true,
      reason: "handed_off",
      endedAt: ENDED_AT,
    });
    // Another client (another process) ending the same conversation with the same reason.
    const again = fetchMock(() => replayed("handed_off", "2026-11-30T09:59:00Z"));
    expect(await makeClient(again.fetch).endConversation(CONVERSATION, { reason: "handed_off", at: AT })).toMatchObject({
      recorded: false,
      reason: "handed_off",
      endedAt: "2026-11-30T09:59:00Z",
    });
  });

  it("a body without the fields reads them from what was sent", async () => {
    const { fetch } = fetchMock(() => new Response(null, { status: 201 }));
    expect(await makeClient(fetch).endConversation(CONVERSATION, { reason: "abandoned", at: AT })).toEqual({
      recorded: true,
      reason: "abandoned",
      endedAt: AT,
      raw: {},
    });
    const odd = fetchMock(() => jsonResponse(200, { reason: "finished", ended_at: 12 }));
    expect(await makeClient(odd.fetch).endConversation(CONVERSATION, { reason: "completed", at: AT })).toMatchObject({
      recorded: false,
      reason: "completed",
      endedAt: AT,
      raw: { reason: "finished", ended_at: 12 },
    });
  });

  it("with no time sent, endedAt is the answer's ended_at, and this host's clock only when the answer has none", async () => {
    const { fetch } = fetchMock(() => recorded("completed", "2026-11-30T10:00:02.000Z"));
    expect((await makeClient(fetch).endConversation(CONVERSATION, { reason: "completed" })).endedAt).toBe("2026-11-30T10:00:02.000Z");
    const empty = fetchMock(() => new Response(null, { status: 201 }));
    const before = Date.now();
    const end = await makeClient(empty.fetch).endConversation(CONVERSATION, { reason: "completed" });
    expect(Date.parse(end.endedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(end.endedAt)).toBeLessThanOrEqual(Date.now());
    expect(empty.calls[0]!.json).toEqual({ reason: "completed" });
  });

  it("409 is a GovernConflictError with code conversation_end_conflict, sent once and never retried", async () => {
    const { fetch, calls } = fetchMock(conflict);
    const error = await makeClient(fetch, { maxRetries: 3 })
      .endConversation(CONVERSATION, { reason: "abandoned", at: AT })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GovernConflictError);
    expect(error).toMatchObject({ status: 409, kind: null, code: "conversation_end_conflict", retryable: false });
    expect((error as Error).message).not.toContain("conversation_end_conflict");
    expect(calls).toHaveLength(1);
  });

  it("404 is a GovernApiError with code conversation_not_found, not a conflict, sent once and never retried", async () => {
    const { fetch, calls } = fetchMock(notFound);
    const error = await makeClient(fetch, { maxRetries: 3 })
      .endConversation(CONVERSATION, { reason: "completed", at: AT })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GovernApiError);
    expect(error).not.toBeInstanceOf(GovernConflictError);
    expect(error).toMatchObject({ status: 404, kind: null, code: "conversation_not_found", retryable: false });
    expect(calls).toHaveLength(1);
  });

  it("422 is a GovernApiError with code conversation_end_at_in_future, not a conflict, never retried, and the conversation can be ended again", async () => {
    const { fetch, calls } = fetchMock([inFuture, () => recorded()]);
    const govern = makeClient(fetch, { maxRetries: 3 });
    const error = await govern.endConversation(CONVERSATION, { reason: "completed", at: "2026-11-30T11:00:00Z" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GovernApiError);
    expect(error).not.toBeInstanceOf(GovernConflictError);
    expect(error).toMatchObject({ status: 422, kind: null, code: "conversation_end_at_in_future", retryable: false });
    expect((error as Error).message).not.toContain("conversation_end_at_in_future");
    expect(calls).toHaveLength(1);
    // The refused call is not kept: the same client ends the conversation with a time the API takes.
    expect((await govern.endConversation(CONVERSATION, { reason: "completed", at: AT })).recorded).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("a timeout after the end landed is retried, answered 200, and resolves recorded false with one end on record", async () => {
    // A stand-in for the API's record: one end per conversation, the same reason again answered 200.
    const record = new Map<string, { reason: ConversationEndReason; ended_at: string }>();
    let attempts = 0;
    const { fetch, calls } = fetchMock((call) => {
      attempts += 1;
      const body = call.json as { reason: ConversationEndReason; at: string };
      const existing = record.get(call.url.pathname);
      if (existing) return jsonResponse(existing.reason === body.reason ? 200 : 409, endView(existing.reason, existing.ended_at));
      record.set(call.url.pathname, { reason: body.reason, ended_at: body.at });
      // The first attempt is recorded, and its answer never arrives: the transport times out.
      if (attempts === 1) return new Promise<Response>(() => {});
      return jsonResponse(201, endView(body.reason, body.at));
    });
    const end = await makeClient(fetch, { timeoutMs: 50, maxRetries: 1 }).endConversation(CONVERSATION, { reason: "completed", at: AT });
    expect(end).toMatchObject({ recorded: false, reason: "completed", endedAt: AT });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.json).toEqual(calls[0]!.json);
    expect(record.size).toBe(1);
  });

  it("a 5xx is retried by the transport with the same body, and the end is recorded once", async () => {
    const { fetch, calls } = fetchMock([() => jsonResponse(503, { kind: "SERVICE_UNAVAILABLE_ERROR", error_message: "down" }), () => recorded()]);
    const end = await makeClient(fetch, { maxRetries: 1 }).endConversation(CONVERSATION, { reason: "completed", at: AT });
    expect(end.recorded).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.json).toEqual(calls[0]!.json);
  });
});

describe("endConversation: refused before anything is sent", () => {
  const refused: [string, unknown, unknown, RegExp][] = [
    ["a blank conversation id", "  ", { reason: "completed" }, /conversationId is required/],
    ["a conversation id over the API's bound", "c".repeat(188), { reason: "completed" }, /conversationId must be at most 187/],
    ["no input", CONVERSATION, undefined, /pass `\{ reason \}`/],
    ["an unknown reason", CONVERSATION, { reason: "finished" }, /`reason` must be completed, abandoned, handed_off or error/],
    ["a missing reason", CONVERSATION, {}, /`reason` must be/],
    ["a time that is not RFC 3339", CONVERSATION, { reason: "completed", at: "yesterday" }, /`at` must be a valid Date/],
    ["an invalid Date", CONVERSATION, { reason: "completed", at: new Date("nope") }, /`at` must be a valid Date/],
    ["a detail that is not a string", CONVERSATION, { reason: "error", detail: 42 }, /`detail` must be a string/],
    ["a detail over 200 characters", CONVERSATION, { reason: "error", detail: "x".repeat(201) }, /`detail` must be at most 200 characters/],
    ["a detail with a newline inside", CONVERSATION, { reason: "error", detail: "going\naway" }, /`detail` must not contain control characters/],
    ["a detail with a NUL", CONVERSATION, { reason: "error", detail: "close\u0000" }, /`detail` must not contain control characters/],
    ["a detail with a C1 control character", CONVERSATION, { reason: "error", detail: "a\u009fb" }, /`detail` must not contain control characters/],
    ["a conversation id with a control character", "conv\u0007id", { reason: "completed" }, /conversationId must not contain control characters/],
  ];
  for (const [name, id, input, message] of refused) {
    it(name, async () => {
      const { fetch, calls } = fetchMock(() => recorded());
      const govern = makeClient(fetch);
      const error = await govern.endConversation(id as string, input as never).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(GovernConfigError);
      expect((error as Error).message).toMatch(message);
      expect(calls).toHaveLength(0);
    });
  }

  it("counts the detail in code points, as the API does", async () => {
    const { fetch, calls } = fetchMock(() => recorded());
    const govern = makeClient(fetch);
    // 200 astral characters are 400 UTF-16 units and 200 characters.
    await govern.endConversation("a", { reason: "error", detail: "\u{1F600}".repeat(200) });
    await expect(govern.endConversation("b", { reason: "error", detail: "\u{1F600}".repeat(201) })).rejects.toBeInstanceOf(GovernConfigError);
    expect(calls).toHaveLength(1);
  });

  it("a refused call is not remembered: the conversation can still be ended", async () => {
    const { fetch, calls } = fetchMock(() => recorded());
    const govern = makeClient(fetch);
    await expect(govern.endConversation(CONVERSATION, { reason: "done" as never })).rejects.toBeInstanceOf(GovernConfigError);
    expect((await govern.endConversation(CONVERSATION, { reason: "completed", at: AT })).recorded).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe("endConversation: one call per conversation per client", () => {
  it("a second call sends nothing, resolves with the first result whatever its reason, and says so on onEvent", async () => {
    const events: GovernEvent[] = [];
    const { fetch, calls } = fetchMock(() => recorded());
    const govern = makeClient(fetch, { onEvent: (event) => events.push(event) });
    const first = await govern.endConversation(CONVERSATION, { reason: "completed", at: AT });
    const second = await govern.endConversation(CONVERSATION, { reason: "error", detail: "late close" });
    expect(second).toBe(first);
    expect(calls.filter((call) => call.url.pathname === PATH)).toHaveLength(1);
    const warnings = events.filter((event) => event.type === "error");
    expect(warnings).toEqual([{ type: "error", operation: "end_conversation", error: expect.stringContaining("already called") }]);
    expect(JSON.stringify(warnings)).not.toContain("late close");
  });

  it("knows the conversation by its id trimmed as the API trims it: a padded id is the same conversation", async () => {
    const { fetch, calls } = fetchMock(() => recorded());
    const govern = makeClient(fetch);
    const first = await govern.endConversation("conv-1", { reason: "completed", at: AT });
    expect(await govern.endConversation(" conv-1", { reason: "completed", at: AT })).toBe(first);
    expect(await govern.endConversation("conv-1\u0085", { reason: "completed", at: AT })).toBe(first);
    expect(calls).toHaveLength(1);
  });

  it("a call while the first is in flight shares its answer, and one request is sent", async () => {
    const gate = deferred<Response>();
    const { fetch, calls } = fetchMock(() => gate.promise);
    const govern = makeClient(fetch);
    const a = govern.endConversation(CONVERSATION, { reason: "completed", at: AT });
    const b = govern.endConversation(CONVERSATION, { reason: "completed", at: AT });
    await tick();
    expect(calls).toHaveLength(1);
    gate.resolve(recorded());
    expect(await b).toEqual(await a);
  });

  it("a later call is not checked beyond its conversation id: fields the first call would refuse still resolve with the first result", async () => {
    const events: GovernEvent[] = [];
    const { fetch, calls } = fetchMock(() => recorded());
    const govern = makeClient(fetch, { onEvent: (event) => events.push(event) });
    const first = await govern.endConversation(CONVERSATION, { reason: "completed", at: AT });
    for (const input of [{ reason: "error", detail: "x".repeat(201) }, null, undefined, { reason: "finished" }, { reason: "completed", at: "yesterday" }]) {
      expect(await govern.endConversation(CONVERSATION, input as never), JSON.stringify(input)).toBe(first);
    }
    expect(calls).toHaveLength(1);
    expect(events.filter((event) => event.type === "error")).toHaveLength(5);
    // The conversation id is still checked: it names the earlier call.
    await expect(govern.endConversation("  ", { reason: "completed" })).rejects.toBeInstanceOf(GovernConfigError);
  });

  it("a call sharing the first one in flight carries the first call's signal: its abort rejects both, and the conversation can be ended again", async () => {
    const { fetch, calls } = fetchMock([() => new Promise<Response>(() => {}), () => recorded()]);
    const govern = makeClient(fetch);
    const controller = new AbortController();
    const a = govern.endConversation(CONVERSATION, { reason: "completed", at: AT, signal: controller.signal });
    const b = govern.endConversation(CONVERSATION, { reason: "completed", at: AT });
    await tick();
    controller.abort(new Error("the caller left"));
    await expect(a).rejects.toBeInstanceOf(GovernAbortError);
    await expect(b).rejects.toBeInstanceOf(GovernAbortError);
    expect(calls).toHaveLength(1);
    expect((await govern.endConversation(CONVERSATION, { reason: "completed", at: AT })).recorded).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("a first call that failed is forgotten, so a later call is sent", async () => {
    const { fetch, calls } = fetchMock([notFound, () => recorded("abandoned")]);
    const govern = makeClient(fetch);
    await expect(govern.endConversation(CONVERSATION, { reason: "abandoned", at: AT })).rejects.toMatchObject({ code: "conversation_not_found" });
    const end = await govern.endConversation(CONVERSATION, { reason: "abandoned", at: AT });
    expect(end).toMatchObject({ recorded: true, reason: "abandoned" });
    expect(calls).toHaveLength(2);
  });

  it("each conversation, and each client, is its own", async () => {
    const { fetch, calls } = fetchMock(() => recorded());
    const one = makeClient(fetch);
    const two = makeClient(fetch);
    await one.endConversation("a", { reason: "completed", at: AT });
    await one.endConversation("b", { reason: "completed", at: AT });
    await two.endConversation("a", { reason: "completed", at: AT });
    expect(calls.map((call) => call.url.pathname)).toEqual([
      "/api/v1/govern/conversations/a/end",
      "/api/v1/govern/conversations/b/end",
      "/api/v1/govern/conversations/a/end",
    ]);
  });
});

describe("the error code on every API error", () => {
  it("is read from the body's code when it is a short token, and kept out of the message", async () => {
    const { fetch } = fetchMock(() => jsonResponse(400, { kind: "BAD_REQUEST_ERROR", error_message: "no", code: "project_field_removed", details: [] }));
    const error = await makeClient(fetch).getDecision("d-1").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 400, code: "project_field_removed" });
    expect((error as Error).message).toBe("AnyBio Govern API responded 400 (BAD_REQUEST_ERROR)");
  });

  it("is null when the body has none, or carries something that is not a code", async () => {
    for (const code of [undefined, null, 7, "", "two words", "x".repeat(101)]) {
      const { fetch } = fetchMock(() => jsonResponse(400, { kind: "BAD_REQUEST_ERROR", error_message: "no", code }));
      const error = await makeClient(fetch).getDecision("d-1").catch((caught: unknown) => caught);
      expect((error as GovernApiError).code, String(code)).toBeNull();
    }
    const { fetch } = fetchMock(() => new Response("not json", { status: 400 }));
    expect(((await makeClient(fetch).getDecision("d-1").catch((caught: unknown) => caught)) as GovernApiError).code).toBeNull();
  });

  it("is null on an error built without one", () => {
    const error = new GovernApiError({ status: 500, kind: null, serverMessage: null, retryable: true, retryAfterMs: null });
    expect(error.code).toBeNull();
  });
});
