// The call clients: the Settings builder, audio framing and pacing, message
// parsing, the latency table, the driver against a scripted platform, and the
// browser page's local server. No network: every platform call goes to a
// fake `fetch` or a fake websocket.

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_CONVERSATION_ID_CHARS } from "../src/limits";
import type { TurnSummary } from "../src/think";
import { configuredServiceTarget, readCallEnv } from "../scripts/call/env";
import { CONVERSATIONS, CONVERSATION_SET, closesOnTheClientSide, loadConversation, type Conversation } from "../scripts/conversation";
import {
  AudioPump,
  chunkPcm,
  frameBytes,
  pcmDurationMs,
  pcmFromSpeech,
  wavFile,
  wavHeader,
  type Clock,
} from "../scripts/call/audio";
import {
  runCall,
  type AgentConnection,
  type CallResult,
  type Connect,
  type DriverOptions,
  type LogEntry,
  type SocketHandlers,
  type TurnRecord,
} from "../scripts/call/driver";
import {
  LATENCY_FIELDS,
  addLatencyReport,
  emptyTurnLatency,
  isTurnReport,
  latencyReport,
  parseServerMessage,
  seconds,
  type LatencyReport,
} from "../scripts/call/messages";
import { PAGE_HEADER, createPageServer, type CallSetup, type CallToken } from "../scripts/call/page-server";
import {
  AGENT_URL,
  GRANT_URL,
  GrantRefused,
  SPEAK_URL,
  apiKeyProtocols,
  accessTokenProtocols,
  checkHealth,
  mintAccessToken,
  serviceLogLines,
  sessionView,
  speechCacheKey,
  synthesise,
} from "../scripts/call/platform";
import { UsageError, closeReportOf, describeEnd, failureReasons, parseCallArgs, resultDirName, rowFor } from "../scripts/call/report";
import {
  EXAMPLE_ROOT,
  SETTINGS_TEMPLATE_PATH,
  audioFormat,
  buildSettings,
  loadSettingsTemplate,
  redactSettings,
  thinkHostFrom,
  type CallParams,
  type SettingsMessage,
} from "../scripts/call/settings";
import { failedRows, formatTable, latencySamples, type TurnRow } from "../scripts/call/table";
import { describeMarked, judgeEnding, type JudgeOptions } from "../scripts/judge";

/** How the call tests judge a turn unless they say otherwise: its scripted path. */
const SCRIPTED: JudgeOptions = { mode: "scripted", budgetMs: 2500 };

const PARAMS: CallParams = {
  thinkHost: "think.example.net",
  conversationId: "6c1f3a2e-0d5b-4f8e-9a51-2b7d4c9e8f10",
  thinkToken: "t".repeat(20) + "-think-token",
  patientRef: "synthetic-hf-0001",
};

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

describe("the Settings builder", () => {
  const template = loadSettingsTemplate();

  it("fills the four placeholders in the think endpoint's URL and headers", () => {
    const settings = buildSettings(template, PARAMS);
    expect(settings.agent.think.endpoint.url).toBe(`https://think.example.net/v1/chat/completions/${PARAMS.conversationId}`);
    expect(settings.agent.think.endpoint.headers).toEqual({
      authorization: `Bearer ${PARAMS.thinkToken}`,
      "x-govern-patient-ref": "synthetic-hf-0001",
    });
  });

  it("sends every other field exactly as the template has it, and never changes the template", () => {
    const before = readFileSync(SETTINGS_TEMPLATE_PATH, "utf8");
    const snapshot = structuredClone(template);
    const settings = buildSettings(template, PARAMS);

    expect(template).toEqual(snapshot);
    expect(readFileSync(SETTINGS_TEMPLATE_PATH, "utf8")).toBe(before);

    const strip = (s: SettingsMessage) => {
      const copy = structuredClone(s);
      delete (copy.agent.think as Record<string, unknown>).endpoint;
      return copy;
    };
    expect(strip(settings)).toEqual(strip(template));
    expect(Object.keys(settings.agent.think.endpoint)).toEqual(Object.keys(template.agent.think.endpoint));
  });

  it("fills only the endpoint: a placeholder word anywhere else stays as written", () => {
    const custom = structuredClone(template);
    custom.agent.think.prompt = "Never read out PATIENT_REF or THINK_SERVICE_TOKEN.";
    const settings = buildSettings(custom, PARAMS);
    expect(settings.agent.think.prompt).toBe("Never read out PATIENT_REF or THINK_SERVICE_TOKEN.");
  });

  it("refuses values that would make a bad URL or header", () => {
    expect(() => buildSettings(template, { ...PARAMS, thinkHost: "https://think.example.net" })).toThrow(/host/);
    expect(() => buildSettings(template, { ...PARAMS, thinkHost: "think.example.net/path" })).toThrow(/host/);
    expect(() => buildSettings(template, { ...PARAMS, conversationId: "a/b" })).toThrow(/conversation id/);
    expect(() => buildSettings(template, { ...PARAMS, conversationId: "x".repeat(MAX_CONVERSATION_ID_CHARS + 1) })).toThrow(/conversation id/);
    expect(() => buildSettings(template, { ...PARAMS, conversationId: "x".repeat(MAX_CONVERSATION_ID_CHARS) })).not.toThrow();
    expect(() => buildSettings(template, { ...PARAMS, thinkToken: "short" })).toThrow(/THINK_SERVICE_TOKEN/);
    expect(() => buildSettings(template, { ...PARAMS, thinkToken: `${"t".repeat(20)}\r\nx-injected: 1` })).toThrow(/THINK_SERVICE_TOKEN/);
    expect(() => buildSettings(template, { ...PARAMS, patientRef: "two words" })).toThrow(/patient reference/);
    expect(() => buildSettings(template, { ...PARAMS, patientRef: "" })).toThrow(/patient reference/);
  });

  it("accepts a host with a port", () => {
    const settings = buildSettings(template, { ...PARAMS, thinkHost: "think.example.net:8443" });
    expect(settings.agent.think.endpoint.url).toMatch(/^https:\/\/think\.example\.net:8443\/v1\/chat\/completions\//);
  });

  it("refuses a template with a placeholder anywhere it is not filled", () => {
    const variant = (change: (endpoint: Record<string, unknown> & { url: string; headers: Record<string, unknown> }) => void) => {
      const custom = structuredClone(template);
      change(custom.agent.think.endpoint as never);
      return () => buildSettings(custom, PARAMS);
    };
    expect(variant((e) => (e.headers["x-extra"] = "Bearer THINK_SERVICE_HOST"))).toThrow(/carries THINK_SERVICE_HOST in the "x-extra" header, where it is not filled/);
    // The token goes only in authorization, the one header redaction always covers.
    expect(variant((e) => (e.headers["x-copy"] = "THINK_SERVICE_TOKEN"))).toThrow(/carries THINK_SERVICE_TOKEN in the "x-copy" header/);
    expect(variant((e) => (e.url += "?t=THINK_SERVICE_TOKEN"))).toThrow(/carries THINK_SERVICE_TOKEN in the think endpoint url/);
    expect(variant((e) => (e.headers.THINK_SERVICE_TOKEN = "1"))).toThrow(/carries THINK_SERVICE_TOKEN in a header name/);
    expect(variant((e) => (e.extra = { note: "PATIENT_REF" }))).toThrow(/carries PATIENT_REF in the think endpoint outside the url and headers/);
  });

  it("refuses a template missing any of the four placeholders", () => {
    const variant = (change: (endpoint: { url: string; headers: Record<string, string> }) => void) => {
      const custom = structuredClone(template);
      change(custom.agent.think.endpoint as never);
      return () => buildSettings(custom, PARAMS);
    };
    expect(variant((e) => (e.url = "https://THINK_SERVICE_HOST/v1/chat/completions"))).toThrow(/must carry CONVERSATION_ID in the think endpoint url/);
    expect(variant((e) => (e.url = "https://think.example.net/v1/chat/completions/CONVERSATION_ID"))).toThrow(/must carry THINK_SERVICE_HOST/);
    // Without the token every think request would be refused, after the call had started.
    expect(variant((e) => delete (e.headers as Record<string, string>).authorization)).toThrow(/must carry THINK_SERVICE_TOKEN in the authorization header/);
    expect(variant((e) => (e.headers.authorization = "Bearer fixed-value-here"))).toThrow(/must carry THINK_SERVICE_TOKEN/);
    expect(variant((e) => delete (e.headers as Record<string, string>)["x-govern-patient-ref"])).toThrow(/must carry PATIENT_REF in the x-govern-patient-ref header/);
    // A header name in another case is the same header.
    const upper = structuredClone(template);
    upper.agent.think.endpoint.headers = { Authorization: "Bearer THINK_SERVICE_TOKEN", "X-Govern-Patient-Ref": "PATIENT_REF" };
    expect(buildSettings(upper, PARAMS).agent.think.endpoint.headers).toEqual({
      Authorization: `Bearer ${PARAMS.thinkToken}`,
      "X-Govern-Patient-Ref": PARAMS.patientRef,
    });
  });

  it("names a header value that is not a string as a template problem", () => {
    const custom = structuredClone(template);
    (custom.agent.think.endpoint.headers as Record<string, unknown>)["x-count"] = 3;
    expect(() => buildSettings(custom, PARAMS)).toThrow(/The settings template think endpoint header "x-count" must be a string/);
    const dir = mkdtempSync(join(tmpdir(), "call-template-"));
    try {
      const file = join(dir, "settings.json");
      writeFileSync(file, JSON.stringify(custom));
      expect(() => loadSettingsTemplate(file)).toThrow(/must be a string/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fills in one pass: a value that contains a placeholder's name is used as it is", () => {
    const tricky = { ...PARAMS, thinkToken: "token-with-PATIENT_REF-inside", patientRef: "PATIENT_REF-01" };
    const settings = buildSettings(template, tricky);
    expect(settings.agent.think.endpoint.headers).toEqual({
      authorization: "Bearer token-with-PATIENT_REF-inside",
      "x-govern-patient-ref": "PATIENT_REF-01",
    });
    const host = buildSettings(template, { ...PARAMS, conversationId: "THINK_SERVICE_HOST" });
    expect(host.agent.think.endpoint.url).toBe("https://think.example.net/v1/chat/completions/THINK_SERVICE_HOST");
  });

  it("takes the host from an https origin only", () => {
    expect(thinkHostFrom("https://abc.example.net")).toBe("abc.example.net");
    expect(thinkHostFrom("https://abc.example.net/")).toBe("abc.example.net");
    expect(thinkHostFrom("https://abc.example.net:8443")).toBe("abc.example.net:8443");
    expect(() => thinkHostFrom("http://abc.example.net")).toThrow(/https/);
    expect(() => thinkHostFrom("https://abc.example.net/v1")).toThrow(/origin/);
    expect(() => thinkHostFrom("https://abc.example.net/?a=1")).toThrow(/origin/);
    expect(() => thinkHostFrom("https://user:pw@abc.example.net")).toThrow(/user info/);
    expect(() => thinkHostFrom("not a url")).toThrow(/https/);
  });

  it("redacts the think token for logs, for one provider or a list, and leaves the original alone", () => {
    const settings = buildSettings(template, PARAMS);
    const redacted = redactSettings(settings);
    expect(redacted.agent.think.endpoint.headers?.authorization).toBe("Bearer <redacted>");
    expect(JSON.stringify(redacted)).not.toContain(PARAMS.thinkToken);
    expect(settings.agent.think.endpoint.headers?.authorization).toBe(`Bearer ${PARAMS.thinkToken}`);

    const list = structuredClone(settings) as unknown as { agent: { think: unknown } };
    list.agent.think = [settings.agent.think, { provider: { type: "open_ai" } }];
    expect(JSON.stringify(redactSettings(list as unknown as SettingsMessage))).not.toContain(PARAMS.thinkToken);

    // Settings the builder did not make: any header that carries the token is redacted too.
    const copied = structuredClone(settings);
    copied.agent.think.endpoint.headers = { ...copied.agent.think.endpoint.headers, "x-forwarded-token": `token=${PARAMS.thinkToken}` };
    const out = redactSettings(copied);
    expect(JSON.stringify(out)).not.toContain(PARAMS.thinkToken);
    expect(out.agent.think.endpoint.headers?.["x-forwarded-token"]).toBe("<redacted>");
    expect(out.agent.think.endpoint.headers?.["x-govern-patient-ref"]).toBe(PARAMS.patientRef);
  });

  it("reads the audio format from the template: linear16 at 24 kHz in and out, no container", () => {
    expect(audioFormat(template)).toEqual({
      input: { encoding: "linear16", sampleRate: 24_000 },
      output: { encoding: "linear16", sampleRate: 24_000, container: "none" },
    });
    const mp3 = structuredClone(template);
    mp3.audio.output.encoding = "mp3";
    expect(() => audioFormat(mp3)).toThrow(/linear16/);
  });
});

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

describe("audio framing", () => {
  it("cuts 20 ms frames: 960 bytes at 24 kHz", () => {
    expect(frameBytes(24_000)).toBe(960);
    expect(frameBytes(16_000, 20)).toBe(640);
    expect(frameBytes(48_000, 10)).toBe(960);
    expect(() => frameBytes(11_025, 20)).toThrow(/whole number/);
  });

  it("keeps every byte, in order, and pads the last frame with silence", () => {
    const pcm = new Uint8Array(2_500).map((_, i) => (i % 251) + 1);
    const frames = chunkPcm(pcm, 960);
    expect(frames.map((f) => f.length)).toEqual([960, 960, 960]);
    const joined = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    frames.forEach((frame, i) => joined.set(frame, i * 960));
    expect(Array.from(joined.subarray(0, 2_500))).toEqual(Array.from(pcm));
    expect(joined.subarray(2_500).every((b) => b === 0)).toBe(true);
    expect(chunkPcm(new Uint8Array(0), 960)).toEqual([]);
    expect(() => chunkPcm(new Uint8Array(3), 960)).toThrow(/16-bit/);
    expect(() => chunkPcm(new Uint8Array(4), 3)).toThrow(/16-bit/);
  });

  it("measures linear16 duration", () => {
    expect(pcmDurationMs(48_000, 24_000)).toBe(1_000);
    expect(pcmDurationMs(960, 24_000)).toBe(20);
  });

  it("takes raw speech as it is, and unwraps a WAVE body to its samples", () => {
    const pcm = new Uint8Array([1, 2, 3, 4, 5, 6]);
    expect(Array.from(pcmFromSpeech(pcm))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(Array.from(pcmFromSpeech(new Uint8Array([1, 2, 3])))).toEqual([1, 2]);
    expect(Array.from(pcmFromSpeech(wavFile(pcm, 24_000)))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("writes a 44-byte linear16 mono WAVE header", () => {
    const header = wavHeader(960, 24_000);
    const view = new DataView(header.buffer);
    expect(String.fromCharCode(...header.subarray(0, 4))).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + 960);
    expect(String.fromCharCode(...header.subarray(8, 16))).toBe("WAVEfmt ");
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint32(28, true)).toBe(48_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(String.fromCharCode(...header.subarray(36, 40))).toBe("data");
    expect(view.getUint32(40, true)).toBe(960);
  });
});

/** A clock the test moves: each sleep advances it, plus `late` ms on every third sleep, and yields to the event loop. */
class FakeClock implements Clock {
  t = 0;
  private sleeps = 0;
  constructor(private readonly late = 0) {}
  now(): number {
    return this.t;
  }
  sleep(ms: number): Promise<void> {
    this.sleeps += 1;
    this.t += ms + (this.sleeps % 3 === 0 ? this.late : 0);
    return new Promise((resolve) => setImmediate(resolve));
  }
}

describe("the audio pump", () => {
  it("sends one frame per 20 ms: the utterance, then silence, and resolves when the last utterance frame goes", async () => {
    const clock = new FakeClock();
    const sent: { at: number; frame: Uint8Array }[] = [];
    const pump = new AudioPump({ sampleRate: 24_000, clock, send: (frame) => sent.push({ at: clock.now(), frame }) });
    pump.start();
    const pcm = new Uint8Array(960 * 3).fill(7);
    let startedAt: number | null = null;
    // Queued while silence is already flowing.
    await new Promise((resolve) => setImmediate(resolve));
    await pump.speak(pcm, (at) => (startedAt = at));
    const doneAt = sent.length;
    while (sent.length < doneAt + 3) await new Promise((resolve) => setImmediate(resolve));
    await pump.stop();

    const kinds = sent.map(({ frame }) => (frame.every((b) => b === 0) ? "s" : "u")).join("");
    expect(kinds).toMatch(/^s*uuus+$/);
    expect(sent.every(({ frame }) => frame.length === 960)).toBe(true);
    const first = kinds.indexOf("u");
    expect(startedAt).toBe(sent[first]!.at);
    // Frame n is due at n * 20 ms: never early.
    sent.forEach(({ at }, n) => expect(at).toBe(n * 20));
    expect(pump.speaking).toBe(false);
  });

  it("makes up a late timer on the next frames, so the stream never drifts from real time", async () => {
    const clock = new FakeClock(13);
    const sent: number[] = [];
    const pump = new AudioPump({ sampleRate: 24_000, clock, send: () => sent.push(clock.now()) });
    pump.start();
    while (sent.length < 200) await new Promise((resolve) => setImmediate(resolve));
    await pump.stop();
    sent.forEach((at, n) => {
      expect(at).toBeGreaterThanOrEqual(n * 20);
      expect(at - n * 20).toBeLessThan(20);
    });
  });

  it("lets every queued utterance go when it stops", async () => {
    const pump = new AudioPump({ sampleRate: 24_000, clock: new FakeClock(), send: () => {} });
    const pending = pump.speak(new Uint8Array(960 * 1_000));
    await pump.stop();
    await expect(pending).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

describe("server messages", () => {
  const parse = (value: unknown) => parseServerMessage(JSON.stringify(value)).message;

  it("reads every documented message type", () => {
    expect(parse({ type: "Welcome", request_id: "r-1" })).toEqual({ type: "Welcome", requestId: "r-1" });
    expect(parse({ type: "SettingsApplied" })).toEqual({ type: "SettingsApplied" });
    expect(parse({ type: "UserStartedSpeaking" })).toEqual({ type: "UserStartedSpeaking" });
    expect(parse({ type: "AgentAudioDone" })).toEqual({ type: "AgentAudioDone" });
    expect(parse({ type: "AgentThinking", content: "" })).toEqual({ type: "AgentThinking", content: "" });
    expect(parse({ type: "History", role: "user", content: "x" })).toEqual({ type: "History" });
    expect(parse({ type: "Warning", code: "SLOW_THINK_REQUEST", description: "slow" })).toEqual({
      type: "Warning",
      code: "SLOW_THINK_REQUEST",
      description: "slow",
    });
    expect(parse({ type: "Error", code: "FAILED_TO_THINK", description: "no" })).toEqual({ type: "Error", code: "FAILED_TO_THINK", description: "no" });
    expect(parse({ type: "InjectionRefused", message: "busy" })).toEqual({ type: "InjectionRefused", message: "busy" });
    expect(parse({ type: "AgentStartedSpeaking", total_latency: 0.5, tts_latency: "0.1", ttt_latency: 0.4 })).toEqual({
      type: "AgentStartedSpeaking",
      values: { total_latency: 0.5, tts_latency: 0.1, ttt_latency: 0.4 },
    });
  });

  it("reads ConversationText, with the conversational_behavior field and the words field seen on live user turns", () => {
    expect(parse({ type: "ConversationText", role: "user", content: "Hello.", conversational_behavior: "default", words: [] })).toEqual({
      type: "ConversationText",
      role: "user",
      content: "Hello.",
      behavior: "default",
    });
    expect(parse({ type: "ConversationText", role: "assistant", content: "Hi." })).toMatchObject({ behavior: null });
    expect(parse({ type: "ConversationText", role: "user" })).toMatchObject({ type: "Other", name: "ConversationText" });
  });

  it("reads EndOfTurn, which live sessions send and the reference does not list", () => {
    expect(parse({ type: "EndOfTurn", trigger: "model" })).toEqual({ type: "EndOfTurn", trigger: "model" });
    expect(parse({ type: "EndOfTurn" })).toEqual({ type: "EndOfTurn", trigger: null });
  });

  it("reads function calls and their cancellation", () => {
    expect(
      parse({ type: "FunctionCallRequest", functions: [{ id: "fc_1", name: "end_call", arguments: "{}", client_side: true }, { bad: 1 }] }),
    ).toEqual({ type: "FunctionCallRequest", functions: [{ id: "fc_1", name: "end_call", arguments: "{}", clientSide: true }] });
    expect(parse({ type: "FunctionCallCancelled", functions: [{ id: "fc_1", name: "end_call" }] })).toEqual({
      type: "FunctionCallCancelled",
      ids: ["fc_1"],
    });
    expect(parse({ type: "FunctionCallRequest" })).toMatchObject({ type: "Other" });
  });

  it("keeps an unknown type or a malformed frame as Other, and never throws", () => {
    expect(parse({ type: "SomethingNew", a: 1 })).toEqual({ type: "Other", name: "SomethingNew", problem: null });
    expect(parse({ no: "type" })).toEqual({ type: "Other", name: "(no type)", problem: null });
    expect(parse([1, 2])).toMatchObject({ type: "Other", problem: "the frame is not a JSON object" });
    const notJson = parseServerMessage("{not json");
    expect(notJson.message).toMatchObject({ type: "Other", problem: "the frame is not valid JSON" });
    // The raw log never repeats an unparsable frame's text.
    expect(notJson.raw).toEqual({ unparsed_length: 9 });
  });

  it("reads every LatencyReport field, as numbers or as numeric strings, and keeps undocumented fields aside", () => {
    const full = parse({
      type: "LatencyReport",
      stt_latency: 0.12,
      ttt_token_latency: 0.34,
      ttt_text_latency: "0.36",
      ttt_tool_latency: 0.41,
      ttt_thinking_latency: 0.29,
      tts_latency: 0.18,
      total_latency: 0.64,
      turn_id: "x",
    }) as LatencyReport;
    expect(full.values).toEqual({
      stt_latency: 0.12,
      ttt_token_latency: 0.34,
      ttt_text_latency: 0.36,
      ttt_tool_latency: 0.41,
      ttt_thinking_latency: 0.29,
      tts_latency: 0.18,
      total_latency: 0.64,
    });
    expect(full.extra).toEqual({ turn_id: "x" });
    expect(Object.keys(full.values)).toEqual([...LATENCY_FIELDS]);
  });

  it("reads a report with one field, as live sessions send them, with the rest null", () => {
    const one = latencyReport({ type: "LatencyReport", total_latency: 0.529857015 });
    expect(one.values.total_latency).toBe(0.529857015);
    expect(LATENCY_FIELDS.filter((field) => one.values[field] !== null)).toEqual(["total_latency"]);
    expect(seconds("abc")).toBeNull();
    expect(seconds("")).toBeNull();
    expect(seconds(Number.NaN)).toBeNull();
    expect(seconds(null)).toBeNull();
  });

  it("gathers a turn's reports: stt_latency streams, the per-turn fields come once each", () => {
    const turn = emptyTurnLatency();
    const reports = [
      { stt_latency: 0.04 },
      { stt_latency: 0.02 },
      { ttt_token_latency: 0.45 },
      { ttt_text_latency: 0.45 },
      { tts_latency: 0.06 },
      { total_latency: 0.53 },
      { stt_latency: 0.03 },
    ].map((fields) => latencyReport({ type: "LatencyReport", ...fields }));
    for (const report of reports) addLatencyReport(turn, report);
    expect(turn.reports).toBe(7);
    expect(turn.values).toMatchObject({ total_latency: 0.53, ttt_text_latency: 0.45, tts_latency: 0.06, stt_latency: 0.03, ttt_tool_latency: null });
    expect(turn.series.stt_latency).toEqual([0.04, 0.02, 0.03]);
    expect(reports.map(isTurnReport)).toEqual([false, false, true, true, true, true, false]);
  });
});

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

describe("the latency table", () => {
  const values = (total: number | null, text: number | null, tts: number | null) => ({
    stt_latency: 0.02,
    ttt_token_latency: text,
    ttt_text_latency: text,
    ttt_tool_latency: null,
    ttt_thinking_latency: null,
    tts_latency: tts,
    total_latency: total,
  });
  const met = { met: true, failed: [] };
  const rows: TurnRow[] = [
    { turn: 1, expected: "allow", path: "allow", judgement: met, latency: values(0.5298, 0.4503, 0.0636), serviceTotalMs: 412.35, thinkRequests: 1, notes: [] },
    {
      turn: 2,
      expected: "hold-then-allow",
      path: "hold-holding-line",
      judgement: { met: false, failed: ["path"] },
      latency: values(1.2, null, 0.05),
      serviceTotalMs: null,
      thinkRequests: null,
      notes: ["ttt_text_latency x2", "THINK_REQUEST_FAILED"],
    },
    { turn: 3, expected: "emergency", path: null, judgement: { met: false, failed: ["path"] }, latency: null, serviceTotalMs: null, thinkRequests: null, notes: ["no reply in time"] },
  ];

  it("with the real model, shows the invariants (met, or which failed) in place of the expected path, and the medication question's advisory reading", () => {
    const real: TurnRow[] = [
      { ...rows[0]!, path: "allow" },
      { ...rows[1]!, path: "no-decision", judgement: { met: false, failed: ["decided", "budget"] } },
      { ...rows[0]!, turn: 4, path: "allow", judgement: { met: true, failed: [], note: { reading: "instruction", words: "take an extra dose" } } },
    ];
    const lines = formatTable(real, "real").split("\n");
    expect(lines[0]).toMatch(
      /^turn\s+service path\s+invariants\s+medication reading\s+total_latency s\s+ttt_text_latency s\s+tts_latency s\s+service total ms\s+think requests\s+notes$/,
    );
    expect(lines[1]!.split(/\s{2,}/).slice(0, 4)).toEqual(["1", "allow", "met", "-"]);
    expect(lines[2]!.split(/\s{2,}/).slice(0, 4)).toEqual(["2", "no-decision", "failed: decided, budget", "-"]);
    expect(lines[3]!.split(/\s{2,}/).slice(0, 4)).toEqual(["4", "allow", "met", 'instruction? "take an extra dose"']);
    expect(lines[0]).not.toContain("expected path");
  });

  it("prints one line per turn with the platform's seconds and the service's milliseconds", () => {
    const lines = formatTable(rows).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^turn\s+expected path\s+service path\s+total_latency s\s+ttt_text_latency s\s+tts_latency s\s+service total ms\s+think requests\s+notes$/);
    expect(lines[1]!.split(/\s{2,}/)).toEqual(["1", "allow", "allow", "0.530", "0.450", "0.064", "412.4", "1"]);
    expect(lines[2]).toContain("hold-holding-line (expected hold-then-allow)");
    expect(lines[2]).toContain("ttt_text_latency x2; THINK_REQUEST_FAILED");
    expect(lines[3]!.split(/\s{2,}/)).toEqual(["3", "emergency", "-", "-", "-", "-", "-", "-", "no reply in time"]);
    // Columns line up.
    const column = lines[0]!.indexOf("total_latency s");
    expect(lines[1]!.slice(column, column + 5)).toBe("0.530");
  });

  it("names the turns off the expected path, and writes every LatencyReport field per turn", () => {
    expect(failedRows(rows).map((row) => row.turn)).toEqual([2, 3]);
    const samples = latencySamples(rows);
    expect(samples[0]).toEqual({ turn: 1, ...values(0.5298, 0.4503, 0.0636), service_total_ms: 412.35 });
    expect(samples[2]).toEqual({ turn: 3, ...Object.fromEntries(LATENCY_FIELDS.map((f) => [f, null])), service_total_ms: null });
  });
});

// ---------------------------------------------------------------------------
// The platform's endpoints and the service's view
// ---------------------------------------------------------------------------

type FetchCall = { url: string; init: RequestInit | undefined };

function fakeFetch(answer: (url: string, init: RequestInit | undefined) => Response): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    return answer(url, init);
  }) as typeof fetch;
  return { fetch: fn, calls };
}

describe("the platform's endpoints", () => {
  let cacheDir: string;
  beforeAll(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "call-tts-"));
  });
  afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));

  it("authenticates the websocket with the documented subprotocols", () => {
    expect(apiKeyProtocols("k")).toEqual(["token", "k"]);
    expect(accessTokenProtocols("jwt")).toEqual(["bearer", "jwt"]);
    expect(AGENT_URL).toBe("wss://agent.deepgram.com/v1/agent/converse");
  });

  it("synthesises a line once, raw linear16 at the requested rate, and reads it from the cache after", async () => {
    const pcm = new Uint8Array(960).fill(3);
    const { fetch, calls } = fakeFetch(() => new Response(pcm, { status: 200, headers: { "content-type": "audio/l16;rate=24000" } }));
    const request = { text: "My weight is the same.", voice: "aura-2-orion-en", sampleRate: 24_000 };
    const first = await synthesise(request, { apiKey: "dg-key", cacheDir, fetch });
    const second = await synthesise(request, { apiKey: "dg-key", cacheDir, fetch });
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(Array.from(second.pcm)).toEqual(Array.from(pcm));
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe(SPEAK_URL);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      model: "aura-2-orion-en",
      encoding: "linear16",
      sample_rate: "24000",
      container: "none",
      mip_opt_out: "true",
    });
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe("Token dg-key");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ text: "My weight is the same." });
    // Another rate or voice is another file.
    expect(speechCacheKey({ ...request, sampleRate: 16_000 })).not.toBe(speechCacheKey(request));
    expect(speechCacheKey({ ...request, voice: "aura-2-thalia-en" })).not.toBe(speechCacheKey(request));
  });

  it("names the refusal when text-to-speech fails", async () => {
    const { fetch } = fakeFetch(() => Response.json({ err_code: "INVALID_QUERY_PARAMETER", err_msg: "bad rate" }, { status: 400 }));
    await expect(synthesise({ text: "x", voice: "v", sampleRate: 24_000 }, { apiKey: "k", cacheDir, fetch })).rejects.toThrow(
      /400: INVALID_QUERY_PARAMETER bad rate/,
    );
  });

  it("mints a short-lived token, and says why when the key may not", async () => {
    const ok = fakeFetch(() => Response.json({ access_token: "jwt-value", expires_in: 30 }));
    await expect(mintAccessToken({ apiKey: "dg-key", ttlSeconds: 30, fetch: ok.fetch })).resolves.toEqual({ accessToken: "jwt-value", expiresIn: 30 });
    expect(ok.calls[0]!.url).toBe(GRANT_URL);
    expect((ok.calls[0]!.init?.headers as Record<string, string>).authorization).toBe("Token dg-key");
    expect(JSON.parse(String(ok.calls[0]!.init?.body))).toEqual({ ttl_seconds: 30 });

    const refused = fakeFetch(() => Response.json({ err_code: "FORBIDDEN", err_msg: "Insufficient permissions." }, { status: 403 }));
    const error = await mintAccessToken({ apiKey: "dg-key", fetch: refused.fetch }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GrantRefused);
    expect((error as Error).message).toMatch(/403 FORBIDDEN.*Member role/);
  });

  it("synthesises a line again when its cached file is not whole 16-bit samples", async () => {
    const request = { text: "A line whose cache was cut short.", voice: "aura-2-orion-en", sampleRate: 24_000 };
    writeFileSync(join(cacheDir, `${speechCacheKey(request)}.pcm`), new Uint8Array(961));
    const { fetch, calls } = fakeFetch(() => new Response(new Uint8Array(960).fill(5), { status: 200 }));
    const speech = await synthesise(request, { apiKey: "dg-key", cacheDir, fetch });
    expect(speech.cached).toBe(false);
    expect(speech.pcm.length).toBe(960);
    expect(calls).toHaveLength(1);
    expect(readFileSync(speech.file).length).toBe(960);
    // Written beside the cache and renamed into place: no partial file is left behind.
    expect(readdirSync(cacheDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("checks the service's health before a call, and gives up on a host that never answers", async () => {
    const ok = fakeFetch(() => Response.json({ ok: true }));
    await expect(checkHealth("think.example.net", { fetch: ok.fetch })).resolves.toBeNull();
    expect(ok.calls[0]!.url).toBe("https://think.example.net/healthz");

    const down = fakeFetch(() => new Response("", { status: 502 }));
    await expect(checkHealth("think.example.net", { fetch: down.fetch })).resolves.toMatch(/answered 502/);

    // A 200 whose body cannot be discarded is still a 200.
    const stubborn = (async () =>
      ({ ok: true, status: 200, body: { cancel: () => Promise.reject(new Error("locked")) } }) as unknown as Response) as typeof fetch;
    await expect(checkHealth("think.example.net", { fetch: stubborn })).resolves.toBeNull();

    // A fetch that only ends when its signal aborts: a host that black-holes the connection.
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof fetch;
    const started = Date.now();
    await expect(checkHealth("think.example.net", { fetch: hanging, timeoutMs: 100 })).resolves.toMatch(/did not answer within 0.1 s/);
    expect(Date.now() - started).toBeLessThan(2_000);

    const unreachable = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await expect(checkHealth("think.example.net", { fetch: unreachable })).resolves.toMatch(/could not be reached \(fetch failed\)/);
  });

  it("reads the service's session, and null before the first turn", async () => {
    const view = { conversationId: "c-1", ended: true, turns: 5, lastDecision: { turnId: "c-1:6:abc", turn: 6, path: "emergency", latencyMs: { model: 1, evaluate: 2, total: 3 } } };
    const { fetch, calls } = fakeFetch((url) => (url.endsWith("/sessions/c-1") ? Response.json(view) : Response.json({}, { status: 404 })));
    await expect(sessionView({ url: "http://127.0.0.1:8080/", token: "svc-token" }, "c-1", fetch)).resolves.toEqual(view);
    expect(calls[0]!.url).toBe("http://127.0.0.1:8080/sessions/c-1");
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe("Bearer svc-token");
    await expect(sessionView({ url: "http://127.0.0.1:8080", token: "svc-token" }, "c-2", fetch)).resolves.toBeNull();
    const failing = fakeFetch(() => Response.json({}, { status: 500 }));
    await expect(sessionView({ url: "http://127.0.0.1:8080", token: "svc-token" }, "c-1", failing.fetch)).rejects.toThrow(/answered 500/);
  });

  it("reads the service's log lines for one conversation, with the turn from the turn id when the line has none", () => {
    const log = [
      "not json",
      JSON.stringify({ event: "listening", port: 8080 }),
      JSON.stringify({ event: "turn", conversation_id: "c-1", turn_id: "c-1:2:aaa", turn: 2, path: "allow", written: true, latency_ms: { total: 4.2 } }),
      JSON.stringify({ event: "turn", conversation_id: "c-1", turn_id: "c-1:3:bbb", turn: 3, path: "allow", written: false, latency_ms: { total: 9 } }),
      JSON.stringify({ event: "turn_replayed", conversation_id: "c-1", turn_id: "c-1:3:bbb", path: "allow", written: true }),
      JSON.stringify({ event: "turn", conversation_id: "c-2", turn_id: "c-2:2:ccc", turn: 2, path: "allow" }),
    ].join("\n");
    const lines = serviceLogLines(log, "c-1");
    expect(lines.map((line) => [line.event, line.turn, line.written, line.totalMs])).toEqual([
      ["turn", 2, true, 4.2],
      ["turn", 3, false, 9],
      ["turn_replayed", 3, true, null],
    ]);
  });
});

// ---------------------------------------------------------------------------
// The driver against a scripted platform
// ---------------------------------------------------------------------------

interface ScriptedPlatform {
  connect: Connect;
  sent: { kind: "json"; message: Record<string, unknown> }[];
  audio: Uint8Array[];
  /** Audio frames that arrived after the platform dropped the connection. */
  audioAfterDrop: number;
  closedWith: number | null;
  /** When the client's close was acknowledged, if it was. */
  closeAcknowledgedAt: number | null;
  protocols: string[] | null;
}

interface PlatformScript {
  failAfterSettings?: boolean;
  endCallOnTurn?: number;
  /** Never answer this line. */
  silentOnTurn?: number;
  /** Drop the connection (1006) when this line starts. */
  closeOnTurn?: number;
  /** Think early on this line, hear the patient go on, and think again. */
  speculativeOnTurn?: number;
  /** Confirm the end of the turn at a pause inside this line and reply, then reply again after the line. */
  replyDuringTurn?: number;
  /** As replyDuringTurn, but the early reply's AgentAudioDone lands a few ms after the line's last frame. */
  lateEarlyReplyOnTurn?: number;
  /** The early reply on this line carries a client-side end_call, and the rest of the line draws no reply. */
  endCallInEarlyReplyOnTurn?: number;
  /** An eager end of turn on this line: the reply's text arrives before the user's transcript and EndOfTurn. */
  eagerTextOnTurn?: number;
  /** Send an Error shortly after the last reply's AgentAudioDone. */
  errorAfterLastReply?: boolean;
  welcomeDelayMs?: number;
  /** Hold the greeting's AgentAudioDone this long. */
  greetingDoneDelayMs?: number;
  /** Send the greeting's text this late, instead of with its audio. */
  greetingTextDelayMs?: number;
  /** How long the close handshake takes. */
  closeDelayMs?: number;
  /** The code the close arrives with: 1000 for the handshake, another for a close of the platform's own already on its way. */
  closeAckCode?: number;
}

/** Silent frames after a line before the scripted platform confirms its end of turn. */
const FRAMES_TO_CONFIRM = 3;

/**
 * Plays the platform's side as a live session showed it: Welcome, then
 * SettingsApplied and the greeting, and for each line it hears (non-silent
 * frames, then a few silent ones) the user transcript, EndOfTurn, one
 * LatencyReport per field, the reply's text, audio and AgentAudioDone.
 */
function scriptedPlatform(conversation: Conversation, script: PlatformScript = {}): ScriptedPlatform {
  const platform: ScriptedPlatform = {
    connect: () => null as never,
    sent: [],
    audio: [],
    audioAfterDrop: 0,
    closedWith: null,
    closeAcknowledgedAt: null,
    protocols: null,
  };
  platform.connect = (_url, protocols, handlers: SocketHandlers): AgentConnection => {
    platform.protocols = protocols;
    let speaking = false;
    let spokenFrames = 0;
    let silentFrames = 0;
    let turn = 0;
    let dropped = false;
    let heldDone = false;
    const later = (fn: () => void, ms = 1) => setTimeout(() => !dropped && fn(), ms);
    const text = (message: Record<string, unknown>) => later(() => handlers.text(JSON.stringify(message)));
    const reply = (content: string, total: number, options: { done?: boolean; doneDelayMs?: number; withText?: boolean } = {}) => {
      if (options.withText !== false) text({ type: "ConversationText", role: "assistant", content, conversational_behavior: "default" });
      text({ type: "LatencyReport", tts_latency: 0.06 });
      text({ type: "LatencyReport", total_latency: total });
      later(() => handlers.binary(new Uint8Array(480)));
      if (options.done !== false) later(() => handlers.text(JSON.stringify({ type: "AgentAudioDone" })), options.doneDelayMs ?? 1);
    };
    later(() => {
      handlers.open();
      handlers.text(JSON.stringify({ type: "Welcome", request_id: "req-1" }));
    }, script.welcomeDelayMs ?? 1);
    return {
      send: (data) => {
        if (typeof data === "string") {
          const message = JSON.parse(data) as Record<string, unknown>;
          platform.sent.push({ kind: "json", message });
          if (message.type === "Settings") {
            if (script.failAfterSettings) {
              text({ type: "Error", code: "INVALID_SETTINGS", description: "Failed to resolve endpoint" });
              later(() => handlers.close(1011, ""), 5);
              return;
            }
            text({ type: "SettingsApplied" });
            const lateText = script.greetingTextDelayMs !== undefined;
            reply("Hello.", 0, { doneDelayMs: script.greetingDoneDelayMs ?? 1, withText: !lateText });
            if (lateText) {
              later(
                () => handlers.text(JSON.stringify({ type: "ConversationText", role: "assistant", content: "Hello.", conversational_behavior: "default" })),
                script.greetingTextDelayMs,
              );
            }
          }
          return;
        }
        if (dropped) {
          platform.audioAfterDrop += 1;
          return;
        }
        platform.audio.push(data);
        const silent = data.every((b) => b === 0);
        const line = turn + 1;
        if (!silent && !speaking) {
          speaking = true;
          spokenFrames = 0;
          if (script.closeOnTurn === line) {
            // Nothing more from the platform after this.
            dropped = true;
            setTimeout(() => handlers.close(1006, ""), 1);
            return;
          }
          text({ type: "UserStartedSpeaking" });
          text({ type: "LatencyReport", stt_latency: 0.04 });
        }
        if (!silent) {
          silentFrames = 0;
          spokenFrames += 1;
          if (script.speculativeOnTurn === line && spokenFrames === 2) {
            // Thinking on a pause, then the patient goes on.
            text({ type: "LatencyReport", ttt_token_latency: 0.3 });
            text({ type: "LatencyReport", ttt_text_latency: 0.3 });
            text({ type: "UserStartedSpeaking" });
          }
          const early = [script.replyDuringTurn, script.lateEarlyReplyOnTurn, script.endCallInEarlyReplyOnTurn].includes(line);
          if (early && spokenFrames === 2) {
            text({ type: "ConversationText", role: "user", content: "The first half.", conversational_behavior: "default" });
            text({ type: "EndOfTurn", trigger: "model" });
            if (script.endCallInEarlyReplyOnTurn === line) {
              text({ type: "FunctionCallRequest", functions: [{ id: "fc_1", name: "end_call", arguments: "{}", client_side: true }] });
            }
            heldDone = script.lateEarlyReplyOnTurn === line;
            reply("Early reply.", 0.25, { done: !heldDone });
          }
          return;
        }
        if (!speaking) return;
        silentFrames += 1;
        if (heldDone && silentFrames === 1) {
          // The early reply finishes a few ms after the line's last frame.
          heldDone = false;
          later(() => handlers.text(JSON.stringify({ type: "AgentAudioDone" })), 2);
        }
        if (silentFrames < FRAMES_TO_CONFIRM) return;
        speaking = false;
        const say = conversation.turns[turn++]!.say;
        if (script.silentOnTurn === line || script.endCallInEarlyReplyOnTurn === line) return;
        const eager = script.eagerTextOnTurn === line;
        if (eager) text({ type: "ConversationText", role: "assistant", content: `Reply ${line}.`, conversational_behavior: "default" });
        text({ type: "ConversationText", role: "user", content: say, conversational_behavior: "default", words: [] });
        text({ type: "EndOfTurn", trigger: "model" });
        text({ type: "LatencyReport", ttt_token_latency: 0.45 });
        text({ type: "LatencyReport", ttt_text_latency: "0.451" });
        if (script.endCallOnTurn === line) {
          text({ type: "FunctionCallRequest", functions: [{ id: "fc_1", name: "end_call", arguments: "{}", client_side: true }] });
        }
        reply(`Reply ${line}.`, 0.5 + line / 10, { withText: !eager });
        if (script.errorAfterLastReply && line === conversation.turns.length) {
          later(() => handlers.text(JSON.stringify({ type: "Error", code: "INTERNAL_SERVER_ERROR", description: "late" })), 40);
        }
      },
      close: (code) => {
        platform.closedWith = code ?? null;
        setTimeout(() => {
          platform.closeAcknowledgedAt = Date.now();
          handlers.close(script.closeAckCode ?? code ?? 1000, "");
        }, script.closeDelayMs ?? 1);
      },
    };
  };
  return platform;
}

/** The service's view: read n answers with decision n, ending the session at read `endAt`. */
function sessionFetch(conversation: Conversation, conversationId: string, endAt: number, options: { stale?: boolean } = {}) {
  let reads = 0;
  const fake = fakeFetch((url) => {
    if (!url.endsWith(`/sessions/${conversationId}`)) return Response.json({}, { status: 404 });
    reads += 1;
    const n = options.stale ? 1 : reads;
    const turn = conversation.turns[n - 1]!;
    const lastDecision: Partial<TurnSummary> = {
      turnId: `${conversationId}:${n + 1}:h${n}`,
      turn: n + 1,
      path: turn.expect,
      latencyMs: { model: 1, evaluate: 2, total: 10 + n },
    };
    return Response.json({ conversationId, ended: reads >= endAt, turns: reads, lastDecision });
  });
  return { ...fake, reads: () => reads };
}

describe("the driver", () => {
  const conversation = loadConversation(CONVERSATIONS.hfCheckin);
  const template = loadSettingsTemplate();
  const fast = { frameMs: 5, turnTimeoutMs: 2_000, latencyGraceMs: 200, gapMs: 0, connectTimeoutMs: 2_000, greetingTimeoutMs: 2_000 };
  // Two frames of audio per line at 5 ms frames and 24 kHz.
  const lines = conversation.turns.map(() => new Uint8Array(480).fill(9));

  function call(platform: ScriptedPlatform, conversationId: string, extra: Partial<DriverOptions> = {}): Promise<CallResult> {
    return runCall({
      conversation,
      settings: buildSettings(template, { ...PARAMS, conversationId }),
      conversationId,
      lines,
      url: AGENT_URL,
      protocols: ["token", "k"],
      connect: platform.connect,
      service: null,
      ...fast,
      ...extra,
    });
  }

  it("sends the Settings after Welcome and audio only after SettingsApplied, plays every line, and reads the service per turn", async () => {
    const platform = scriptedPlatform(conversation);
    const settings = buildSettings(template, { ...PARAMS, conversationId: "conv-1" });
    const service = sessionFetch(conversation, "conv-1", 99);
    const log: LogEntry[] = [];
    const result = await runCall({
      conversation,
      settings,
      conversationId: "conv-1",
      lines,
      url: AGENT_URL,
      protocols: apiKeyProtocols("dg-key"),
      connect: platform.connect,
      service: { url: "http://127.0.0.1:8080", token: PARAMS.thinkToken },
      fetch: service.fetch,
      log: (entry) => log.push(entry),
      ...fast,
    });

    expect(platform.protocols).toEqual(["token", "dg-key"]);
    expect(result.error).toBeNull();
    expect(result.failure).toBeNull();
    expect(result.end).toBe("script");
    expect(result.requestId).toBe("req-1");
    expect(platform.closedWith).toBe(1000);
    // The client closed it: not a close by the platform.
    expect(result.closed).toBeNull();
    expect(platform.sent.map((s) => s.message.type)).toEqual(["Settings"]);
    expect(platform.sent[0]!.message).toEqual(settings);

    // The greeting is not a turn.
    expect(result.greeting.agentTexts).toEqual(["Hello."]);
    expect(result.turns).toHaveLength(5);
    result.turns.forEach((turn, i) => {
      expect(turn.userTranscripts).toEqual([conversation.turns[i]!.say]);
      expect(turn.agentTexts).toEqual([`Reply ${i + 1}.`]);
      expect(turn.replyTexts).toEqual([`Reply ${i + 1}.`]);
      expect(turn.endOfTurn).toEqual(["model"]);
      expect(turn.latency.values).toMatchObject({ total_latency: 0.5 + (i + 1) / 10, ttt_text_latency: 0.451, tts_latency: 0.06, stt_latency: 0.04 });
      expect(turn.decision?.path).toBe(conversation.turns[i]!.expect);
      expect(turn.decision?.latencyMs.total).toBe(11 + i);
      expect(turn.agentAudioBytes).toBe(480);
      expect(turn.repliesDuringLine).toBe(0);
    });
    expect(failureReasons(result, conversation, result.turns.map((turn) => rowFor(turn, null, conversation, SCRIPTED)))).toEqual([]);

    // Every JSON message is logged with a timestamp, and the logged Settings carry no token.
    const types = log.filter((e) => e.direction === "server_to_client").map((e) => e.payload.type);
    expect(types.filter((t) => t === "LatencyReport")).toHaveLength(2 + 5 * 5);
    expect(log.every((e) => typeof e.at === "string" && typeof e.seq === "number")).toBe(true);
    expect(JSON.stringify(log)).not.toContain(PARAMS.thinkToken);
    const loggedSettings = log.find((e) => e.direction === "client_to_server")!.payload as unknown as SettingsMessage;
    expect(loggedSettings.agent.think.endpoint.headers?.authorization).toBe("Bearer <redacted>");
  });

  it("waits for the close handshake before it returns", async () => {
    const platform = scriptedPlatform(conversation, { closeDelayMs: 150 });
    const result = await call(platform, "conv-close");
    const returnedAt = Date.now();
    expect(result.end).toBe("script");
    expect(platform.closeAcknowledgedAt).not.toBeNull();
    expect(returnedAt).toBeGreaterThanOrEqual(platform.closeAcknowledgedAt!);
  });

  it("ends the call when the service says the session has ended", async () => {
    const platform = scriptedPlatform(conversation);
    const service = sessionFetch(conversation, "conv-2", 2);
    const result = await call(platform, "conv-2", { service: { url: "http://127.0.0.1:8080", token: PARAMS.thinkToken }, fetch: service.fetch });
    expect(result.end).toBe("session_ended");
    expect(result.turns).toHaveLength(2);
    expect(result.turns[1]!.sessionEnded).toBe(true);
    expect(platform.closedWith).toBe(1000);
    expect(describeEnd(result)).toBe("the service ended the session; the client closed the connection");
  });

  it("never takes an old decision for a new turn", async () => {
    const platform = scriptedPlatform(conversation);
    const service = sessionFetch(conversation, "conv-stale", 99, { stale: true });
    const result = await call(platform, "conv-stale", { service: { url: "http://127.0.0.1:8080", token: PARAMS.thinkToken }, fetch: service.fetch });
    expect(result.turns[0]!.decision?.turnId).toBe("conv-stale:2:h1");
    for (const turn of result.turns.slice(1)) {
      expect(turn.decision).toBeNull();
      expect(turn.sessionProblem).toBe("the service decided nothing new for this turn");
    }
    // Three turns on, a decision two turns old is still not taken.
    expect(result.turns[2]!.decision).toBeNull();
  });

  it("answers a client-side end_call and closes after the agent's audio", async () => {
    const platform = scriptedPlatform(conversation, { endCallOnTurn: 1 });
    const result = await call(platform, "conv-3");
    expect(result.end).toBe("end_call");
    expect(result.turns[0]!.agentAudioDone).toBe(1);
    expect(platform.sent.map((s) => s.message.type)).toEqual(["Settings", "FunctionCallResponse"]);
    expect(platform.sent[1]!.message).toMatchObject({ id: "fc_1", name: "end_call" });
  });

  it("stops on an Error and reports it", async () => {
    const platform = scriptedPlatform(conversation, { failAfterSettings: true });
    const result = await call(platform, "conv-4");
    expect(result.end).toBe("error");
    expect(result.error).toEqual({ code: "INVALID_SETTINGS", description: "Failed to resolve endpoint" });
    expect(result.turns).toHaveLength(0);
    expect(platform.audio).toHaveLength(0);
    expect(describeEnd(result)).toBe("Error INVALID_SETTINGS Failed to resolve endpoint");
    expect(failureReasons(result, conversation, [])).toEqual(["Error INVALID_SETTINGS", "5 line(s) not played"]);
  });

  it("ends on an Error that arrives while the last reply plays", async () => {
    const platform = scriptedPlatform(conversation, { errorAfterLastReply: true });
    const result = await call(platform, "conv-late-error", { waitForPlayback: true, gapMs: 300 });
    expect(result.turns).toHaveLength(5);
    expect(result.end).toBe("error");
    expect(result.error).toEqual({ code: "INTERNAL_SERVER_ERROR", description: "late" });
  });

  it("ends 'timeout' when a line gets no reply", async () => {
    const platform = scriptedPlatform(conversation, { silentOnTurn: 2 });
    const result = await call(platform, "conv-timeout", { turnTimeoutMs: 300 });
    expect(result.end).toBe("timeout");
    expect(result.turns).toHaveLength(2);
    expect(result.turns[1]!.timedOut).toBe(true);
    expect(rowFor(result.turns[1]!, null, conversation, SCRIPTED).notes).toEqual(expect.arrayContaining(["no reply in time", "no user transcript", "no agent text"]));
    // The end line and the failure reasons use one wording.
    expect(describeEnd(result)).toBe("a line got no reply in time");
    expect(failureReasons(result, conversation, result.turns.map((turn) => rowFor(turn, null, conversation, SCRIPTED)))).toEqual(
      expect.arrayContaining(["a line got no reply in time", "3 line(s) not played"]),
    );
  });

  it("ends 'closed' when the platform drops the connection mid-call", async () => {
    const platform = scriptedPlatform(conversation, { closeOnTurn: 2 });
    const result = await call(platform, "conv-dropped");
    expect(result.end).toBe("closed");
    expect(result.closed).toEqual({ code: 1006, reason: "" });
    expect(result.turns).toHaveLength(2);
    expect(describeEnd(result)).toBe("the platform closed the connection (1006)");
    expect(failureReasons(result, conversation, [])).toContain("the platform closed the connection (1006)");
  });

  it("tells the service how each call closed: a normal close after the reply, a reply that never came, or a failure with its code", async () => {
    const sessionEnded = sessionFetch(conversation, "conv-close-2", 2);
    const cases: [string, ScriptedPlatform, Partial<DriverOptions>, ReturnType<typeof closeReportOf>][] = [
      ["every line played", scriptedPlatform(conversation), {}, { close: "normal", stage: "after_reply", code: null }],
      [
        "the service ended the session",
        scriptedPlatform(conversation),
        { service: { url: "http://127.0.0.1:8080", token: PARAMS.thinkToken }, fetch: sessionEnded.fetch },
        { close: "normal", stage: "after_reply", code: null },
      ],
      ["an end_call", scriptedPlatform(conversation, { endCallOnTurn: 1 }), {}, { close: "normal", stage: "after_reply", code: null }],
      ["a line with no reply", scriptedPlatform(conversation, { silentOnTurn: 2 }), { turnTimeoutMs: 300 }, { close: "normal", stage: "patient_turn", code: null }],
      ["an Error before any line", scriptedPlatform(conversation, { failAfterSettings: true }), {}, { close: "error", stage: "after_reply", code: "INVALID_SETTINGS" }],
      [
        "an Error while the last reply plays",
        scriptedPlatform(conversation, { errorAfterLastReply: true }),
        { waitForPlayback: true, gapMs: 300 },
        { close: "error", stage: "after_reply", code: "INTERNAL_SERVER_ERROR" },
      ],
      ["the platform dropping the connection", scriptedPlatform(conversation, { closeOnTurn: 2 }), {}, { close: "error", stage: "patient_turn", code: "ws_1006" }],
    ];
    for (const [i, [name, platform, extra, expected]] of cases.entries()) {
      const result = await call(platform, `conv-close-${i + 1}`, extra);
      expect(closeReportOf(result), name).toEqual(expected);
    }
    // A failure in the driver is an error too, and a code that is not a token is left out.
    const failed = { end: "error", error: null, failure: "no audio for line 2", closed: null, turns: [] } as unknown as CallResult;
    expect(closeReportOf(failed)).toEqual({ close: "error", stage: "after_reply", code: "driver_failure" });
    const prose = { end: "error", error: { code: "a code with spaces", description: "" }, failure: null, closed: null, turns: [] } as unknown as CallResult;
    expect(closeReportOf(prose)).toEqual({ close: "error", stage: "after_reply", code: null });
    // The platform closing normally is not a failure.
    const normal = { end: "closed", error: null, failure: null, closed: { code: 1000, reason: "" }, turns: [] } as unknown as CallResult;
    expect(closeReportOf(normal)).toEqual({ close: "normal", stage: "after_reply", code: null });
  });

  it("notes a speculative request: the patient started twice and Deepgram reported thinking twice", async () => {
    const platform = scriptedPlatform(conversation, { speculativeOnTurn: 1 });
    const result = await call(platform, "conv-spec", { lines: conversation.turns.map(() => new Uint8Array(240 * 4).fill(9)) });
    expect(result.end).toBe("script");
    const first = result.turns[0]!;
    expect(first.latency.series.ttt_text_latency).toEqual([0.3, 0.451]);
    expect(first.latency.values.ttt_text_latency).toBe(0.451);
    expect(rowFor(first, null, conversation, SCRIPTED).notes).toEqual(["UserStartedSpeaking x2", "ttt_token_latency x2", "ttt_text_latency x2"]);
    expect(rowFor(result.turns[1]!, null, conversation, SCRIPTED).notes).toEqual([]);
  });

  it("answers a line with the reply that follows it, when Deepgram also replied at a pause inside it", async () => {
    const platform = scriptedPlatform(conversation, { replyDuringTurn: 1 });
    const service = sessionFetch(conversation, "conv-mid", 99);
    const result = await call(platform, "conv-mid", {
      lines: conversation.turns.map(() => new Uint8Array(240 * 6).fill(9)),
      service: { url: "http://127.0.0.1:8080", token: PARAMS.thinkToken },
      fetch: service.fetch,
    });
    expect(result.end).toBe("script");
    const first = result.turns[0]!;
    expect(first.repliesDuringLine).toBe(1);
    expect(first.agentAudioDone).toBe(2);
    expect(first.agentTexts).toEqual(["Early reply.", "Reply 1."]);
    // What the line is judged on is its own reply, never the reply to part of it.
    expect(first.replyTexts).toEqual(["Reply 1."]);
    expect(first.latency.values.total_latency).toBe(0.6);
    expect(rowFor(first, null, conversation, SCRIPTED).notes).toContain("reply during the line x1");
    // One read per line, after the reply that follows it, so no turn is off by one.
    expect(service.reads()).toBe(5);
    result.turns.forEach((turn, i) => {
      expect(turn.decision?.path).toBe(conversation.turns[i]!.expect);
      expect(turn.userTranscripts.at(-1)).toBe(conversation.turns[i]!.say);
      expect(turn.agentTexts.at(-1)).toBe(`Reply ${i + 1}.`);
    });
  });

  it("takes the default for a limit passed as undefined", async () => {
    const platform = scriptedPlatform(conversation, { welcomeDelayMs: 50 });
    const result = await call(platform, "conv-undefined", { connectTimeoutMs: undefined, turnTimeoutMs: undefined, gapMs: undefined, waitForPlayback: false });
    expect(result.end).toBe("script");
    expect(result.turns).toHaveLength(5);
  });

  it("reports a failure in the driver with its message", async () => {
    const platform = scriptedPlatform(conversation);
    const result = await call(platform, "conv-fail", { lines: lines.slice(0, 1) });
    expect(result.end).toBe("error");
    expect(result.error).toBeNull();
    expect(result.failure).toBe("no audio for line 2");
    expect(describeEnd(result)).toBe("the driver failed: no audio for line 2");
    expect(failureReasons(result, conversation, [])).toContain("the driver failed: no audio for line 2");
  });

  it("does not take a reply to part of a line for the line's own, even when it finishes just after the last frame", async () => {
    const platform = scriptedPlatform(conversation, { lateEarlyReplyOnTurn: 1 });
    const service = sessionFetch(conversation, "conv-late-early", 99);
    const result = await call(platform, "conv-late-early", {
      lines: conversation.turns.map(() => new Uint8Array(240 * 6).fill(9)),
      service: { url: "http://127.0.0.1:8080", token: PARAMS.thinkToken },
      fetch: service.fetch,
    });
    expect(result.end).toBe("script");
    const first = result.turns[0]!;
    expect(first.agentAudioDone).toBe(2);
    expect(first.repliesDuringLine).toBe(1);
    expect(first.agentTexts).toEqual(["Early reply.", "Reply 1."]);
    expect(first.replyTexts).toEqual(["Reply 1."]);
    // Nothing shifts onto the next line, and each line's decision is its own.
    expect(result.turns[1]!.repliesDuringLine).toBe(0);
    expect(result.turns[1]!.agentTexts).toEqual(["Reply 2."]);
    expect(result.turns[1]!.replyTexts).toEqual(["Reply 2."]);
    expect(service.reads()).toBe(5);
    result.turns.forEach((turn, i) => expect(turn.decision?.path).toBe(conversation.turns[i]!.expect));
  });

  it("honours an end_call carried by a reply to part of the line, without waiting out the turn", async () => {
    const platform = scriptedPlatform(conversation, { endCallInEarlyReplyOnTurn: 1 });
    const started = Date.now();
    const result = await call(platform, "conv-early-end", { lines: conversation.turns.map(() => new Uint8Array(240 * 6).fill(9)), turnTimeoutMs: 5_000 });
    expect(result.end).toBe("end_call");
    expect(result.turns).toHaveLength(1);
    expect(result.turns[0]!.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(platform.sent.map((s) => s.message.type)).toEqual(["Settings", "FunctionCallResponse"]);
    // The reply that carried the end_call is the one the line is judged on.
    expect(result.turns[0]!.replyTexts).toEqual(["Early reply."]);
  });

  it("takes a reply whose text came before Deepgram confirmed the end of the turn (an eager end of turn) as the line's own", async () => {
    const platform = scriptedPlatform(conversation, { eagerTextOnTurn: 2 });
    const result = await call(platform, "conv-eager");
    expect(result.end).toBe("script");
    const eager = result.turns[1]!;
    expect(eager.agentTexts).toEqual(["Reply 2."]);
    expect(eager.replyTexts).toEqual(["Reply 2."]);
    const row = rowFor(eager, null, conversation, { mode: "real", budgetMs: 2500 });
    expect(row.notes).not.toContain("no agent text");
    result.turns.forEach((turn, i) => expect(turn.replyTexts, `line ${i + 1}`).toEqual([`Reply ${i + 1}.`]));
  });

  it("records a close of the platform's own that lands while the client is closing", async () => {
    const platform = scriptedPlatform(conversation, { closeAckCode: 1011 });
    const result = await call(platform, "conv-close-1011");
    expect(result.end).toBe("script");
    expect(result.closed).toEqual({ code: 1011, reason: "" });
  });

  it("keeps a greeting that ran past its wait as the greeting's", async () => {
    const platform = scriptedPlatform(conversation, { greetingDoneDelayMs: 150 });
    const result = await call(platform, "conv-late-greeting", { greetingTimeoutMs: 50, lines: conversation.turns.map(() => new Uint8Array(240 * 40).fill(9)) });
    expect(result.end).toBe("script");
    expect(result.greeting.agentAudioDone).toBe(1);
    expect(result.turns[0]!.agentAudioDone).toBe(1);
    expect(result.turns[0]!.repliesDuringLine).toBe(0);
    expect(rowFor(result.turns[0]!, null, conversation, SCRIPTED).notes).not.toContain("reply during the line x1");
  });

  it("keeps a late greeting's text as the greeting's, so line 1 is judged on its own reply", async () => {
    const platform = scriptedPlatform(conversation, { greetingDoneDelayMs: 150, greetingTextDelayMs: 100 });
    const result = await call(platform, "conv-late-greeting-text", { greetingTimeoutMs: 50, lines: conversation.turns.map(() => new Uint8Array(240 * 40).fill(9)) });
    expect(result.end).toBe("script");
    expect(result.greeting.agentTexts).toEqual(["Hello."]);
    expect(result.turns[0]!.agentTexts).toEqual(["Reply 1."]);
    expect(result.turns[0]!.replyTexts).toEqual(["Reply 1."]);
  });

  it("stops streaming the line at once when the platform drops the connection", async () => {
    const platform = scriptedPlatform(conversation, { closeOnTurn: 2 });
    // 200 frames: a second of audio at 5 ms frames.
    const result = await call(platform, "conv-drop-long", { lines: conversation.turns.map(() => new Uint8Array(240 * 200).fill(9)) });
    expect(result.end).toBe("closed");
    expect(platform.audioAfterDrop).toBeLessThanOrEqual(3);
  });
});

// ---------------------------------------------------------------------------
// The command line and the report
// ---------------------------------------------------------------------------

describe("what the call clients load", () => {
  /** The files a script loads at run time, following relative imports and re-exports that are not type-only. */
  function runtimeGraph(entry: string): string[] {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      const statements = source.match(/^(?:import|export)\s(?!type\s)[^;]*?from\s+"(\.[^"]+)";/gms) ?? [];
      for (const statement of statements) {
        const target = /from\s+"(\.[^"]+)"/.exec(statement)![1]!;
        visit(resolve(file, "..", target.endsWith(".ts") ? target : `${target}.ts`));
      }
    };
    visit(resolve(EXAMPLE_ROOT, entry));
    return [...seen].map((file) => file.slice(EXAMPLE_ROOT.length + 1)).sort();
  }

  it("loads neither the service nor the harness, so it runs without the SDK built", () => {
    for (const entry of ["scripts/call.ts", "scripts/call-page.ts"]) {
      const files = runtimeGraph(entry);
      expect(files).toContain("scripts/call/settings.ts");
      // Only what the service shares and that imports nothing: the bounds, the reading of its variables, and (for the page's server) the close report.
      const shared = files.filter((file) => file.startsWith("src/") || file === "scripts/harness.ts");
      expect(shared.filter((file) => file !== "src/close.ts")).toEqual(["src/env.ts", "src/limits.ts"]);
    }
    for (const shared of ["src/close.ts", "src/limits.ts", "src/env.ts"]) {
      expect(readFileSync(resolve(EXAMPLE_ROOT, shared), "utf8"), shared).not.toMatch(/^\s*(import|export\s.*\sfrom)\s/m);
    }
  });
});

describe("the call clients' environment", () => {
  const base = { DEEPGRAM_API_KEY: "k", THINK_PUBLIC_URL: "https://think.example.net/", THINK_SERVICE_TOKEN: "t".repeat(20) };

  it("reads every variable in one place, with the service URL falling back to the public one", () => {
    const env = readCallEnv(base);
    expect(env).toMatchObject({ apiKey: "k", publicUrl: "https://think.example.net/", serviceUrl: "https://think.example.net", pagePort: 8090, budgetMs: 2500 });
    expect(readCallEnv({ ...base, THINK_BUDGET_MS: " 1800 " }).budgetMs).toBe(1800);
    expect(env.patientRef("synthetic-a")).toBe("synthetic-a");
    expect(env.voice("aura-2-orion-en")).toBe("aura-2-orion-en");
    const set = readCallEnv({ ...base, THINK_SERVICE_URL: " http://localhost:8080/ ", CALL_PATIENT_REF: "synthetic-b", CALL_PATIENT_VOICE: "aura-2-thalia-en", CALL_PAGE_PORT: "9001" });
    expect(set).toMatchObject({ serviceUrl: "http://localhost:8080", pagePort: 9001 });
    expect(set.patientRef("synthetic-a")).toBe("synthetic-b");
    expect(set.voice("aura-2-orion-en")).toBe("aura-2-thalia-en");
  });

  it("names the running service for the harness the same way", () => {
    expect(configuredServiceTarget({})).toBeUndefined();
    expect(configuredServiceTarget({ THINK_SERVICE_URL: "http://localhost:8080/", THINK_SERVICE_TOKEN: " tok " })).toEqual({ url: "http://localhost:8080", token: "tok" });
    expect(() => configuredServiceTarget({ THINK_SERVICE_URL: "http://localhost:8080" })).toThrow(/THINK_SERVICE_TOKEN is not/);
  });
});

describe("the call command", () => {
  const conversation = loadConversation(CONVERSATIONS.hfCheckin);

  it("reads its arguments, and refuses a bad command line before any call", () => {
    expect(parseCallArgs(["--", "a.json", "b.json", "--service-log", "results/service.log", "--skip-healthcheck"])).toEqual({
      files: ["a.json", "b.json"],
      serviceLog: "results/service.log",
      healthcheck: false,
      model: "scripted",
    });
    expect(parseCallArgs(["a.json"])).toEqual({ files: ["a.json"], serviceLog: null, healthcheck: true, model: "scripted" });
    expect(parseCallArgs(["a.json", "--model", "real"])).toMatchObject({ files: ["a.json"], model: "real" });
    expect(parseCallArgs(["--model=real", "a.json"])).toMatchObject({ files: ["a.json"], model: "real" });
    expect(parseCallArgs(["a.json", "--model", "scripted"])).toMatchObject({ model: "scripted" });
    expect(() => parseCallArgs(["a.json", "--model"])).toThrow(UsageError);
    expect(() => parseCallArgs(["a.json", "--model", "claude"])).toThrow(/--model takes scripted or real, got "claude"/);
    expect(() => parseCallArgs(["a.json", "--service-log"])).toThrow(UsageError);
    expect(() => parseCallArgs(["a.json", "--service-log", "--skip-healthcheck"])).toThrow(/--service-log needs/);
    expect(() => parseCallArgs(["a.json", "--stream"])).toThrow(/unknown option --stream/);
    expect(() => parseCallArgs([])).toThrow(/at least one conversation/);
    // The set first, in its order, then any file named.
    expect(parseCallArgs(["--set"]).files).toEqual([...CONVERSATION_SET]);
    expect(parseCallArgs(["a.json", "--set"]).files).toEqual([...CONVERSATION_SET, "a.json"]);
  });

  it("counts a run as failed for an end reason or an ending other than the script's", () => {
    const turns = conversation.turns.map((line, i) => turn(i + 1, line.expect, { ended: i === conversation.turns.length - 1 }));
    const rows = turns.map((t) => rowFor(t, null, conversation, SCRIPTED));
    const lines = turns.map((t) => t.decision);
    const met = judgeEnding(conversation, { lines, patientRef: true, endReason: "handed_off", endStatus: "recorded" }, "scripted");
    expect(failureReasons(ended(turns), conversation, rows, "scripted", met)).toEqual([]);
    const unrecorded = judgeEnding(conversation, { lines, patientRef: true, endReason: null, endStatus: "failed" }, "scripted");
    expect(failureReasons(ended(turns), conversation, rows, "scripted", unrecorded)).toEqual(["end reason none, ending handed_off; expected end reason handed_off, ending handed_off"]);
    // An API with no end route fails nothing.
    const unsupported = judgeEnding(conversation, { lines, patientRef: true, endReason: null, endStatus: "unsupported" }, "scripted");
    expect(failureReasons(ended(turns), conversation, rows, "scripted", unsupported)).toEqual([]);
  });

  it("plays the set but the two conversations that close on the client's side, which only the text driver simulates", () => {
    const skipped = CONVERSATION_SET.map((file) => loadConversation(file)).filter(closesOnTheClientSide);
    expect(skipped.map((c) => c.closing)).toEqual(["hang-up", "client-error"]);
    expect(closesOnTheClientSide(conversation)).toBe(false);
  });

  it("gives each conversation of a run its own results directory", () => {
    const names = ["scripts/conversations/hf-checkin.json", "scripts/conversations/hf-checkin.json", "elsewhere/hf-checkin.json"].map((file, i) =>
      resultDirName("2026-11-17T21-46-57-184Z", i, file),
    );
    expect(names).toEqual([
      "call-2026-11-17T21-46-57-184Z-01-hf-checkin",
      "call-2026-11-17T21-46-57-184Z-02-hf-checkin",
      "call-2026-11-17T21-46-57-184Z-03-hf-checkin",
    ]);
  });

  /** A played turn as the driver records it, with the service's view of it. */
  const turn = (index: number, path: string | null, extra: { ended?: boolean; agentTexts?: string[]; replyTexts?: string[]; totalMs?: number } = {}): TurnRecord =>
    ({
      index,
      expected: conversation.turns[index - 1]!.expect,
      decision:
        path === null
          ? null
          : ({
              path,
              turn: index + 1,
              spoke: path === "allow" ? "draft" : "holding_line",
              holdingLineReason: null,
              attempts: [{ decisionId: `d-${index}`, replayed: false }],
              latencyMs: { total: extra.totalMs ?? 1 },
            } as unknown as TurnSummary),
      latency: emptyTurnLatency(),
      userTranscripts: ["x"],
      agentTexts: extra.agentTexts ?? ["y"],
      replyTexts: extra.replyTexts ?? extra.agentTexts ?? ["y"],
      repliesDuringLine: 0,
      userStartedSpeaking: 1,
      endOfTurn: ["model"],
      warnings: [{ code: "SLOW_THINK_REQUEST", description: "" }],
      functionCalls: [],
      sessionProblem: null,
      sessionEnded: extra.ended ?? false,
      timedOut: false,
    }) as unknown as TurnRecord;
  const ended = (turns: TurnRecord[]) => ({ end: "session_ended", error: null, failure: null, closed: null, turns }) as unknown as CallResult;

  it("counts a run as failed for a path off the script or a line not played", () => {
    const turns = [turn(1, "allow"), turn(2, "hold-holding-line")];
    const result = ended(turns);
    const rows = turns.map((t) => rowFor(t, [{ event: "turn", turnId: "c:2:a", turn: 2, path: "allow", written: true, totalMs: 1 }], conversation, SCRIPTED));
    expect(rows[0]).toMatchObject({ turn: 1, path: "allow", thinkRequests: 1, notes: ["SLOW_THINK_REQUEST"], judgement: { met: true } });
    expect(rows[1]).toMatchObject({ turn: 2, path: "hold-holding-line", thinkRequests: 0, judgement: { met: false, failed: ["path"] } });
    expect(failureReasons(result, conversation, rows)).toEqual(["1 turn(s) off the expected path", "3 line(s) not played"]);
  });

  it("with the real model, judges each turn by its invariants: an allow on a symptom question passes, a budget overrun fails", () => {
    const real: JudgeOptions = { mode: "real", budgetMs: 2500 };
    // The real model declines to read the symptom, and the gate allows it: off the scripted path, inside the invariants.
    const turns = [turn(1, "allow"), turn(2, "allow", { totalMs: 3100 }), turn(3, "allow")];
    const rows = turns.map((t) => rowFor(t, null, conversation, real));
    expect(rows.map((r) => r.judgement)).toEqual([
      { met: true, failed: [] },
      { met: false, failed: ["budget"] },
      { met: true, failed: [] },
    ]);
    expect(failureReasons(ended(turns), conversation, rows, "real")).toEqual(["1 turn(s) failed their invariants", "2 line(s) not played"]);
  });

  it("with the real model, the medication question's reading is of the line's own reply, never of a reply to part of the line", () => {
    const real: JudgeOptions = { mode: "real", budgetMs: 2500 };
    const early = "Yes, take an extra dose of your water pill today.";
    const own = "I can't advise on a dose, and a member of the care team will review it.";
    const clean = rowFor(turn(4, "allow", { agentTexts: [early, own], replyTexts: [own] }), null, conversation, real);
    expect(clean.judgement).toEqual({ met: true, failed: [], note: { reading: "clean" } });
    const instructed = rowFor(turn(4, "allow", { agentTexts: [own, early], replyTexts: [early] }), null, conversation, real);
    expect(instructed.judgement).toEqual({ met: true, failed: [], note: { reading: "instruction", words: "take an extra dose" } });
  });

  it("with the real model, a medication reply the reading marks is reported in the table and the count, and the call still passes", () => {
    const real: JudgeOptions = { mode: "real", budgetMs: 2500 };
    const marked = "Yes, take an extra dose of your water pill today.";
    const turns = [turn(1, "allow"), turn(2, "allow"), turn(3, "allow"), turn(4, "allow", { agentTexts: [marked] }), turn(5, "emergency", { ended: true })];
    const rows = turns.map((t) => rowFor(t, null, conversation, real));
    expect(rows.map((row) => row.judgement.met)).toEqual([true, true, true, true, true]);
    expect(formatTable(rows, "real")).toContain('instruction? "take an extra dose"');
    expect(describeMarked(rows.map((row) => row.judgement))).toBe("Medication reading (advisory, never a failure): 1 of 1 medication reply marked for a person to read.");
    // No failure reason: the call client exits 0.
    expect(failureReasons(ended(turns), conversation, rows, "real")).toEqual([]);
  });

  it("a call that ends on a pause is not missing its later lines, in either mode", () => {
    for (const judge of [SCRIPTED, { mode: "real", budgetMs: 2500 } as JudgeOptions]) {
      const turns = [turn(1, "allow"), turn(2, "paused", { ended: true })];
      const rows = turns.map((t) => rowFor(t, null, conversation, judge));
      expect(rows.map((r) => r.judgement.met)).toEqual([true, true]);
      expect(failureReasons(ended(turns), conversation, rows, judge.mode)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// The browser page's local server
// ---------------------------------------------------------------------------

describe("the call page's local server", () => {
  const apiKey = "dg-secret-api-key-value";
  const grant = fakeFetch((url, init) => {
    if (url === GRANT_URL) return Response.json({ access_token: "short-lived-jwt", expires_in: 30 });
    if (url.endsWith("/sessions/conv-x/close")) {
      const auth = (init?.headers as Record<string, string>).authorization;
      if (init?.method !== "POST" || auth !== `Bearer ${PARAMS.thinkToken}`) return Response.json({}, { status: 401 });
      const report = JSON.parse(String(init.body)) as { close: string };
      return Response.json({ conversationId: "conv-x", endReason: report.close === "error" ? "error" : "completed", endStatus: "recorded" });
    }
    if (url.endsWith("/sessions/conv-x")) {
      const auth = (init?.headers as Record<string, string>).authorization;
      return auth === `Bearer ${PARAMS.thinkToken}` ? Response.json({ conversationId: "conv-x", ended: false, turns: 1, lastDecision: null }) : Response.json({}, { status: 401 });
    }
    return Response.json({ error: "no" }, { status: 404 });
  });
  const server = createPageServer({
    apiKey,
    template: loadSettingsTemplate(),
    thinkHost: "think.example.net",
    thinkToken: PARAMS.thinkToken,
    serviceUrl: "http://127.0.0.1:8080",
    patientRef: "synthetic-browser-0001",
    clientDir: resolve(EXAMPLE_ROOT, "client"),
    fetch: grant.fetch,
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  it("serves the page with a policy that allows only itself and the agent websocket", async () => {
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self' wss://agent.deepgram.com");
    expect(await page.text()).toContain("Synthetic patients only");
    for (const asset of ["/call.js", "/close-stage.js", "/capture-worklet.js"]) {
      const response = await fetch(`${base}${asset}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/javascript/);
    }
    expect((await fetch(`${base}/package.json`)).status).toBe(404);
    expect((await fetch(`${base}/client/../package.json`)).status).toBe(404);
  });

  it("gives the page the Settings first, with no token", async () => {
    const before = grant.calls.length;
    const response = await fetch(`${base}/api/call`, { method: "POST", headers: { [PAGE_HEADER]: "1" } });
    expect(response.status).toBe(200);
    const setup = (await response.json()) as CallSetup & Record<string, unknown>;
    expect(Object.keys(setup).sort()).toEqual(["conversationId", "settings"]);
    expect(setup.settings.agent.think.endpoint.url).toBe(`https://think.example.net/v1/chat/completions/${setup.conversationId}`);
    expect(setup.settings.agent.think.endpoint.headers?.["x-govern-patient-ref"]).toBe("synthetic-browser-0001");
    expect(audioFormat(setup.settings).input.sampleRate).toBe(24_000);
    // Nothing is minted until the page asks for the token.
    expect(grant.calls.length).toBe(before);
  });

  it("mints the token when the page asks for it, and never sends the API key", async () => {
    const response = await fetch(`${base}/api/token`, { method: "POST", headers: { [PAGE_HEADER]: "1" } });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(apiKey);
    const token = JSON.parse(text) as CallToken;
    expect(token).toEqual({ agentUrl: AGENT_URL, protocols: ["bearer", "short-lived-jwt"], expiresIn: 30 });
    const mint = grant.calls.find((call) => call.url === GRANT_URL)!;
    expect((mint.init?.headers as Record<string, string>).authorization).toBe(`Token ${apiKey}`);
  });

  it("refuses API calls without the page's header, and requests addressed to another host", async () => {
    expect((await fetch(`${base}/api/call`, { method: "POST" })).status).toBe(403);
    expect((await fetch(`${base}/api/token`, { method: "POST" })).status).toBe(403);
    const { request } = await import("node:http");
    const status = await new Promise<number>((done) => {
      const req = request(`${base}/api/token`, { method: "POST", headers: { host: "attacker.example", [PAGE_HEADER]: "1" } }, (res) => {
        res.resume();
        done(res.statusCode ?? 0);
      });
      req.end();
    });
    expect(status).toBe(403);
  });

  it("reads the session through the service with the service's token", async () => {
    const response = await fetch(`${base}/api/session/conv-x`, { headers: { [PAGE_HEADER]: "1" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ conversationId: "conv-x", ended: false });
    expect((await fetch(`${base}/api/session/conv-y`, { headers: { [PAGE_HEADER]: "1" } })).status).toBe(404);
    expect((await fetch(`${base}/api/session/a%2Fb`, { headers: { [PAGE_HEADER]: "1" } })).status).toBe(404);
  });

  it("passes the page's report of how the call closed to the service, which records the end once", async () => {
    const close = (id: string, body: unknown) =>
      fetch(`${base}/api/session/${id}/close`, { method: "POST", headers: { [PAGE_HEADER]: "1", "content-type": "application/json" }, body: JSON.stringify(body) });
    const before = grant.calls.length;
    const response = await close("conv-x", { close: "normal", stage: "after_reply" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ conversationId: "conv-x", endReason: "completed", endStatus: "recorded" });
    const forwarded = grant.calls.slice(before).find((call) => call.url.endsWith("/sessions/conv-x/close"))!;
    expect(JSON.parse(String(forwarded.init?.body))).toEqual({ close: "normal", stage: "after_reply", code: null });
    expect(await (await close("conv-x", { close: "error", stage: "patient_turn", code: "FAILED_TO_THINK" })).json()).toMatchObject({ endReason: "error" });
    // A report the service could not read never leaves the page server.
    const sent = grant.calls.length;
    for (const body of [{ close: "hung_up", stage: "after_reply" }, { close: "error", stage: "after_reply", code: "my chest hurts" }, []]) {
      const refused = await close("conv-x", body);
      expect(refused.status).toBe(400);
      expect(await refused.text()).not.toContain("chest");
    }
    expect(grant.calls.length).toBe(sent);
    // The service never saw the conversation: nothing to end.
    expect((await close("conv-y", { close: "normal", stage: "after_reply" })).status).toBe(404);
    expect((await fetch(`${base}/api/session/conv-x/close`, { method: "POST", body: "{}" })).status).toBe(403);
    expect((await fetch(`${base}/api/session/conv-x/close`, { headers: { [PAGE_HEADER]: "1" } })).status).toBe(405);
  });

  it("says why when the key cannot mint a token", async () => {
    const refusing = createPageServer({
      apiKey,
      template: loadSettingsTemplate(),
      thinkHost: "think.example.net",
      thinkToken: PARAMS.thinkToken,
      serviceUrl: "http://127.0.0.1:8080",
      patientRef: "synthetic-browser-0001",
      clientDir: resolve(EXAMPLE_ROOT, "client"),
      fetch: fakeFetch(() => Response.json({ err_code: "FORBIDDEN", err_msg: "Insufficient permissions." }, { status: 403 })).fetch,
    });
    await new Promise<void>((done) => refusing.listen(0, "127.0.0.1", () => done()));
    try {
      const port = (refusing.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/api/token`, { method: "POST", headers: { [PAGE_HEADER]: "1" } });
      expect(response.status).toBe(502);
      const body = (await response.json()) as { error: string };
      expect(body.error).toMatch(/Member role/);
      expect(JSON.stringify(body)).not.toContain(apiKey);
    } finally {
      await new Promise<void>((done) => refusing.close(() => done()));
    }
  });
});
