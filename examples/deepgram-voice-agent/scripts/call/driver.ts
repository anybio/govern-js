// One scripted call through the Voice Agent API: open the websocket, send
// the Settings after Welcome, stream each patient line as binary audio at
// real-time pace (and silence in between), wait for the agent's reply to
// finish, read the service's view of the turn, and close the connection
// when the script ends, the service ends the session, or the platform sends
// an Error.
//
// The transport is injected (`connect`), so the tests drive a scripted
// platform with no network.

import type { TurnSummary } from "../../src/think";
import type { Conversation } from "../conversation";
import { AudioPump, pcmDurationMs, realClock, type Clock } from "./audio";
import {
  addLatencyReport,
  clientMessages,
  emptyTurnLatency,
  isTurnReport,
  parseServerMessage,
  type FunctionCall,
  type ServerMessage,
  type TurnLatency,
} from "./messages";
import { sessionView } from "./platform";
import { audioFormat, redactSettings, type SettingsMessage } from "./settings";

export interface SocketHandlers {
  open(): void;
  text(data: string): void;
  binary(data: Uint8Array): void;
  close(code: number, reason: string): void;
  error(message: string): void;
}

export interface AgentConnection {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type Connect = (url: string, protocols: string[], handlers: SocketHandlers) => AgentConnection;

/** The runtime's WebSocket (Node 22+ and every browser) behind the driver's transport. */
export const connectWebSocket: Connect = (url, protocols, handlers) => {
  const socket = new WebSocket(url, protocols);
  socket.binaryType = "arraybuffer";
  socket.onopen = () => handlers.open();
  socket.onmessage = (event: MessageEvent) => {
    if (typeof event.data === "string") handlers.text(event.data);
    else if (event.data instanceof ArrayBuffer) handlers.binary(new Uint8Array(event.data));
  };
  socket.onerror = () => handlers.error("websocket error");
  socket.onclose = (event: CloseEvent) => handlers.close(event.code, event.reason);
  return {
    send: (data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data);
    },
    close: (code, reason) => {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(code, reason);
    },
  };
};

export interface LogEntry {
  seq: number;
  /** Wall-clock time the frame was sent or received. */
  at: string;
  /** Milliseconds since the driver started, monotonic. */
  t: number;
  direction: "client_to_server" | "server_to_client" | "driver";
  payload: Record<string, unknown>;
}

export interface TurnRecord {
  /** 0 for the greeting, then 1 per scripted line. */
  index: number;
  expected: string | null;
  say: string | null;
  userTranscripts: string[];
  /** Every agent text while this record was current, replies to part of the line included. */
  agentTexts: string[];
  /** For each of `agentTexts`, how many AgentAudioDone messages the record had when it arrived: which reply it belongs to. */
  agentTextReplies: number[];
  /**
   * The agent's text of the reply the line's wait accepted (the one whose
   * AgentAudioDone followed Deepgram's confirmation of the line's end of
   * turn, or the reply that carried an `end_call`): what the patient heard in
   * answer to the line. Chosen once the wait is over, so a reply whose text
   * came before the confirmation (an eager end of turn) is the line's too.
   * Null when no reply was accepted, or the accepted one carried no text.
   */
  replyTexts: string[] | null;
  thinking: number;
  userStartedSpeaking: number;
  warnings: { code: string; description: string }[];
  functionCalls: FunctionCall[];
  /**
   * Every LatencyReport that arrived while this record was current: from the
   * start of its line (or of the call, for the greeting) to the start of the
   * next line.
   */
  latency: TurnLatency;
  /** Fields a report carried that the documentation does not list. */
  latencyExtra: Record<string, unknown>;
  /** `trigger` of each EndOfTurn message in the turn. */
  endOfTurn: (string | null)[];
  agentStartedSpeaking: Record<string, number | null> | null;
  agentAudio: Uint8Array[];
  agentAudioBytes: number;
  /** Driver-relative milliseconds. */
  utteranceStartedAt: number | null;
  utteranceEndedAt: number | null;
  firstAgentAudioAt: number | null;
  /** The latest AgentAudioDone of the turn. */
  agentAudioDoneAt: number | null;
  /** AgentAudioDone messages in the turn. */
  agentAudioDone: number;
  /**
   * Replies to part of the line: Deepgram confirmed an end of turn at a pause
   * inside it and answered that much. They finish during the line or just
   * after it; the driver waits for the reply that follows the confirmation of
   * the line's own end of turn.
   */
  repliesDuringLine: number;
  /** The whole line has been streamed. */
  lineEnded: boolean;
  /**
   * AgentAudioDone messages so far when Deepgram last confirmed an end of
   * turn after the line was streamed (a user ConversationText or an
   * EndOfTurn); null until it has. The line's reply is the next one.
   */
  doneAtConfirmation: number | null;
  /** When the reply being played started arriving, and its bytes: what the playback wait is measured on. */
  replyStartedAt: number | null;
  replyBytes: number;
  /** `lastDecision` from `GET /sessions/:id` after the reply, when it is this turn's. */
  decision: TurnSummary | null;
  sessionEnded: boolean;
  sessionProblem: string | null;
  timedOut: boolean;
}

export type CallEnd = "script" | "session_ended" | "end_call" | "error" | "closed" | "timeout";

export interface CallResult {
  requestId: string | null;
  conversationId: string;
  greeting: TurnRecord;
  turns: TurnRecord[];
  /** The platform's Error message, if one arrived. */
  error: { code: string; description: string } | null;
  /** The platform closed the connection; null when the client closed it. */
  closed: { code: number; reason: string } | null;
  /** Something in the driver failed (an exception), with its message. */
  failure: string | null;
  end: CallEnd;
  framesSent: number;
}

export interface DriverOptions {
  conversation: Conversation;
  /** The filled Settings for this call. */
  settings: SettingsMessage;
  conversationId: string;
  /** The PCM for each scripted line, in order, at the settings' input rate. */
  lines: Uint8Array[];
  url: string;
  protocols: string[];
  connect?: Connect;
  /** The think service, for `GET /sessions/:id` after each reply. Null skips it. */
  service: { url: string; token: string } | null;
  fetch?: typeof fetch;
  clock?: Clock;
  frameMs?: number;
  /** Welcome and SettingsApplied must each arrive within this. */
  connectTimeoutMs?: number;
  greetingTimeoutMs?: number;
  /** From the end of a line to the end of the agent's reply. */
  turnTimeoutMs?: number;
  /** How long to wait for a LatencyReport after AgentAudioDone. */
  latencyGraceMs?: number;
  /** Silence after the agent's reply has played, before the next line. */
  gapMs?: number;
  /** Wait for the agent's audio to play out (as a listener would) before the next line. */
  waitForPlayback?: boolean;
  /** How long to wait for the close handshake after the client closes. */
  closeTimeoutMs?: number;
  log?: (entry: LogEntry) => void;
  narrate?: (line: string) => void;
}

interface Limits {
  connectTimeoutMs: number;
  greetingTimeoutMs: number;
  turnTimeoutMs: number;
  latencyGraceMs: number;
  gapMs: number;
  waitForPlayback: boolean;
  closeTimeoutMs: number;
}

export const DRIVER_DEFAULTS: Readonly<Limits> = {
  connectTimeoutMs: 10_000,
  greetingTimeoutMs: 20_000,
  turnTimeoutMs: 30_000,
  latencyGraceMs: 2_000,
  gapMs: 700,
  waitForPlayback: true,
  closeTimeoutMs: 2_000,
};

export async function runCall(options: DriverOptions): Promise<CallResult> {
  return new CallDriver(options).run();
}

class CallDriver {
  private readonly o: DriverOptions;
  private readonly limits: Limits;
  private readonly clock: Clock;
  private readonly startedAt: number;
  private readonly waiters = new Set<() => void>();
  private connection: AgentConnection | null = null;
  private pump: AudioPump | null = null;
  private seq = 0;
  private readonly outputRate: number;

  private requestId: string | null = null;
  private welcomed = false;
  private applied = false;
  private error: { code: string; description: string } | null = null;
  private closed: { code: number; reason: string } | null = null;
  private failure: string | null = null;
  private closing = false;
  private closeAcknowledged = false;
  private endCallRequested = false;
  /** Agent audio is arriving for a reply that has not had its AgentAudioDone yet. */
  private replyOpen = false;
  /** The greeting ran past its wait; its late audio and AgentAudioDone are still its own. */
  private greetingPending = false;
  /** Every `lastDecision.turnId` a read has seen, so an old decision is never taken for a new turn. */
  private readonly seenTurnIds = new Set<string>();
  private readonly greeting: TurnRecord;
  private readonly turns: TurnRecord[] = [];
  private current: TurnRecord;

  constructor(options: DriverOptions) {
    this.o = options;
    // Per field, so an option passed as undefined still takes its default.
    this.limits = {
      connectTimeoutMs: options.connectTimeoutMs ?? DRIVER_DEFAULTS.connectTimeoutMs,
      greetingTimeoutMs: options.greetingTimeoutMs ?? DRIVER_DEFAULTS.greetingTimeoutMs,
      turnTimeoutMs: options.turnTimeoutMs ?? DRIVER_DEFAULTS.turnTimeoutMs,
      latencyGraceMs: options.latencyGraceMs ?? DRIVER_DEFAULTS.latencyGraceMs,
      gapMs: options.gapMs ?? DRIVER_DEFAULTS.gapMs,
      waitForPlayback: options.waitForPlayback ?? DRIVER_DEFAULTS.waitForPlayback,
      closeTimeoutMs: options.closeTimeoutMs ?? DRIVER_DEFAULTS.closeTimeoutMs,
    };
    this.clock = options.clock ?? realClock;
    this.startedAt = this.clock.now();
    this.outputRate = audioFormat(options.settings).output.sampleRate;
    this.greeting = record(0, null, null);
    this.current = this.greeting;
  }

  async run(): Promise<CallResult> {
    const inputRate = audioFormat(this.o.settings).input.sampleRate;
    let end: CallEnd = "script";
    try {
      this.connection = (this.o.connect ?? connectWebSocket)(this.o.url, this.o.protocols, {
        open: () => this.note("websocket open"),
        text: (data) => this.onText(data),
        binary: (data) => this.onBinary(data),
        close: (code, reason) => this.onClose(code, reason),
        error: (message) => this.note(message),
      });

      if (!(await this.waitFor(() => this.welcomed, this.limits.connectTimeoutMs))) return this.finish(this.stopReason() ?? "timeout", "no Welcome");
      this.sendJson(this.o.settings, redactSettings(this.o.settings) as unknown as Record<string, unknown>);
      if (!(await this.waitFor(() => this.applied, this.limits.connectTimeoutMs))) {
        return this.finish(this.stopReason() ?? "timeout", "no SettingsApplied");
      }

      this.pump = new AudioPump({
        sampleRate: inputRate,
        ...(this.o.frameMs ? { frameMs: this.o.frameMs } : {}),
        clock: this.clock,
        send: (frame) => this.connection?.send(frame),
      });
      this.pump.start();

      if (this.o.settings.agent.greeting) {
        const heard = await this.waitFor(() => this.greeting.agentAudioDone > 0, this.limits.greetingTimeoutMs);
        if (this.stopReason()) return this.finish(this.stopReason()!);
        if (!heard) {
          // Its audio and AgentAudioDone, when they come, are still the greeting's.
          this.greetingPending = true;
          this.note("the greeting did not finish in time; going on");
        }
        await this.waitForPlayback(this.greeting);
      }

      for (const [index, turn] of this.o.conversation.turns.entries()) {
        if (this.stopReason()) break;
        const pcm = this.o.lines[index];
        if (!pcm) throw new Error(`no audio for line ${index + 1}`);
        const rec = record(index + 1, turn.expect, turn.say);
        this.turns.push(rec);
        this.current = rec;
        this.note(`line ${rec.index}: speaking ${Math.round(pcmDurationMs(pcm.length, inputRate))} ms of audio`);
        await this.pump.speak(pcm, (at) => (rec.utteranceStartedAt = this.rel(at)));
        rec.utteranceEndedAt = this.rel(this.clock.now());
        rec.lineEnded = true;
        if (this.stopReason()) break;

        // The line is answered by the reply that follows Deepgram's
        // confirmation of the line's end of turn (the user's ConversationText or
        // EndOfTurn after the last frame). A reply to part of the line does not
        // count, however soon after the last frame it finishes. A client-side
        // end_call ends the wait once no reply is still arriving.
        const replied = await this.waitFor(
          () =>
            (rec.doneAtConfirmation !== null && rec.agentAudioDone > rec.doneAtConfirmation) ||
            (this.endCallRequested && !this.replyOpen && rec.agentAudioDone > 0),
          this.limits.turnTimeoutMs,
        );
        rec.repliesDuringLine = rec.doneAtConfirmation ?? rec.agentAudioDone;
        if (rec.repliesDuringLine > 0) this.note(`line ${rec.index}: ${rec.repliesDuringLine} reply(ies) to part of the line`);
        if (replied) rec.replyTexts = acceptedReplyTexts(rec);
        if (this.stopReason()) break;
        if (!replied) {
          rec.timedOut = true;
          this.note(`line ${rec.index}: no AgentAudioDone within ${this.limits.turnTimeoutMs} ms`);
          end = "timeout";
          break;
        }
        // total_latency is measured to the first byte of agent audio, so it is
        // usually here already; wait a little in case it is not.
        await this.waitFor(() => rec.latency.values.total_latency !== null, this.limits.latencyGraceMs);

        await this.readDecision(rec);
        if (rec.sessionEnded) {
          end = "session_ended";
          break;
        }
        if (this.endCallRequested) {
          end = "end_call";
          break;
        }
        await this.waitForPlayback(rec);
      }
      // An Error or a close during the last wait ends the call as that, whatever the loop reached.
      return await this.finish(this.stopReason() ?? end);
    } catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      this.note(`driver error: ${this.failure}`);
      return this.finish(this.stopReason() ?? "error");
    }
  }

  private async finish(end: CallEnd, why?: string): Promise<CallResult> {
    if (why) this.note(why);
    await this.pump?.stop();
    if (this.connection && !this.closed) {
      // The agent API has no end-of-session message: a normal close ends it.
      // Wait for the close handshake, so the frame leaves before the process does.
      this.closing = true;
      this.connection.close(1000, "call ended");
      await this.until(() => this.closeAcknowledged || this.closed !== null, this.limits.closeTimeoutMs);
    }
    this.log("driver", { event: "end", end });
    return {
      requestId: this.requestId,
      conversationId: this.o.conversationId,
      greeting: this.greeting,
      turns: this.turns,
      error: this.error,
      closed: this.closed,
      failure: this.failure,
      end,
      framesSent: this.pump?.sent ?? 0,
    };
  }

  private stopReason(): CallEnd | null {
    if (this.error) return "error";
    if (this.closed) return "closed";
    return null;
  }

  private async readDecision(rec: TurnRecord): Promise<void> {
    if (!this.o.service) return;
    try {
      const view = await sessionView(this.o.service, this.o.conversationId, this.o.fetch);
      if (!view) {
        rec.sessionProblem = "the service has no session for this conversation";
        return;
      }
      const decision = view.lastDecision;
      if (decision && !this.seenTurnIds.has(decision.turnId)) {
        rec.decision = decision;
        this.seenTurnIds.add(decision.turnId);
      } else {
        rec.sessionProblem = "the service decided nothing new for this turn";
      }
      rec.sessionEnded = view.ended;
      this.log("driver", { event: "session", turn: rec.index, view: view as unknown as Record<string, unknown> });
    } catch (error) {
      rec.sessionProblem = error instanceof Error ? error.message : String(error);
    }
  }

  /** Waits until the reply being played for `rec` would have finished playing, then the gap. */
  private async waitForPlayback(rec: TurnRecord): Promise<void> {
    if (!this.limits.waitForPlayback) return;
    const playedOutAt = rec.replyStartedAt === null ? 0 : rec.replyStartedAt + pcmDurationMs(rec.replyBytes, this.outputRate);
    const wait = Math.max(0, playedOutAt - this.rel(this.clock.now())) + this.limits.gapMs;
    await this.waitFor(() => false, wait);
  }

  private onText(data: string): void {
    const { message, raw } = parseServerMessage(data);
    this.log("server_to_client", raw);
    this.handle(message);
    this.wake();
  }

  private handle(message: ServerMessage): void {
    const rec = this.current;
    switch (message.type) {
      case "Welcome":
        this.requestId = message.requestId;
        this.welcomed = true;
        this.note(`Welcome (request ${message.requestId ?? "?"})`);
        break;
      case "SettingsApplied":
        this.applied = true;
        this.note("SettingsApplied");
        break;
      case "ConversationText":
        if (message.role === "user") {
          rec.userTranscripts.push(message.content);
          this.confirmed(rec);
        } else {
          // Kept by the record the agent's audio goes to: a greeting that ran
          // past its wait keeps its own text, as it keeps its AgentAudioDone.
          const owner = this.audioOwner();
          owner.agentTexts.push(message.content);
          // The reply this text belongs to is the one the owner's next AgentAudioDone ends.
          owner.agentTextReplies.push(owner.agentAudioDone);
        }
        this.note(`ConversationText ${message.role}: "${message.content}"`);
        break;
      case "UserStartedSpeaking":
        rec.userStartedSpeaking += 1;
        this.note("UserStartedSpeaking");
        break;
      case "AgentThinking":
        rec.thinking += 1;
        this.note("AgentThinking");
        break;
      case "AgentStartedSpeaking":
        rec.agentStartedSpeaking = message.values;
        this.note(`AgentStartedSpeaking ${JSON.stringify(message.values)}`);
        break;
      case "AgentAudioDone": {
        const owner = this.audioOwner();
        owner.agentAudioDoneAt = this.rel(this.clock.now());
        owner.agentAudioDone += 1;
        this.replyOpen = false;
        if (owner === this.greeting && this.greetingPending) {
          this.greetingPending = false;
          this.note("the greeting finished late");
        }
        this.note(`AgentAudioDone (${Math.round(pcmDurationMs(owner.replyBytes, this.outputRate))} ms of agent audio)`);
        break;
      }
      case "LatencyReport": {
        // Reports carry one field each and belong to the turn under way: the
        // per-turn fields arrive between the patient's line and the end of the
        // agent's audio, and stt_latency streams all along.
        addLatencyReport(rec.latency, message);
        Object.assign(rec.latencyExtra, message.extra);
        if (isTurnReport(message)) {
          const fields = Object.entries(message.values).filter(([, value]) => value !== null);
          this.note(`LatencyReport ${fields.map(([field, value]) => `${field}=${value}`).join(" ")}`);
        }
        break;
      }
      case "EndOfTurn":
        rec.endOfTurn.push(message.trigger);
        this.confirmed(rec);
        this.note(`EndOfTurn (trigger ${message.trigger ?? "?"})`);
        break;
      case "FunctionCallRequest":
        for (const call of message.functions) {
          rec.functionCalls.push(call);
          this.note(`FunctionCallRequest ${call.name} (client_side ${call.clientSide})`);
          if (!call.clientSide) continue;
          if (call.name === "end_call") {
            this.endCallRequested = true;
            this.sendJson(clientMessages.functionCallResponse(call, "The client ends the call after the agent's audio."));
          } else {
            this.sendJson(clientMessages.functionCallResponse(call, JSON.stringify({ error: "unknown function" })));
          }
        }
        break;
      case "Warning":
        rec.warnings.push({ code: message.code, description: message.description });
        this.note(`Warning ${message.code}: ${message.description}`);
        break;
      case "Error":
        this.error = { code: message.code, description: message.description };
        this.note(`Error ${message.code}: ${message.description}`);
        // The session is over: stop streaming now, mid-line or not.
        void this.pump?.stop();
        break;
      case "Other":
        this.note(`unrecognised message ${message.name}${message.problem ? ` (${message.problem})` : ""}`);
        break;
      default:
        this.note(message.type);
    }
  }

  /** Deepgram confirmed an end of turn. After the line has been streamed, the line's reply is the next one. */
  private confirmed(rec: TurnRecord): void {
    // The patient's turn is under way, so agent audio from here on is not the greeting's.
    if (rec !== this.greeting) this.greetingPending = false;
    if (rec.lineEnded) rec.doneAtConfirmation = rec.agentAudioDone;
  }

  /** The record agent audio belongs to: a greeting that ran past its wait keeps its own until it is done. */
  private audioOwner(): TurnRecord {
    return this.greetingPending ? this.greeting : this.current;
  }

  private onBinary(data: Uint8Array): void {
    const rec = this.audioOwner();
    const now = this.rel(this.clock.now());
    if (rec.firstAgentAudioAt === null) rec.firstAgentAudioAt = now;
    // The first audio of the turn, or the first after an AgentAudioDone, starts a new reply.
    if (rec.replyStartedAt === null || !this.replyOpen) {
      rec.replyStartedAt = now;
      rec.replyBytes = 0;
      this.replyOpen = true;
    }
    rec.agentAudio.push(data);
    rec.agentAudioBytes += data.length;
    rec.replyBytes += data.length;
  }

  private onClose(code: number, reason: string): void {
    // While the client is closing, a normal close is its handshake; any other
    // code is the platform's own, already on its way, and is recorded as such.
    const byPlatform = !this.closing || code !== 1000;
    this.log("driver", { event: "closed", code, reason, by: byPlatform ? "platform" : "client" });
    this.note(`websocket closed ${code}${reason ? ` ${reason}` : ""}`);
    if (byPlatform) {
      this.closed = { code, reason };
      // Nothing more can be sent: stop streaming now, mid-line or not.
      void this.pump?.stop();
    }
    else this.closeAcknowledged = true;
    this.wake();
  }

  private sendJson(message: object, logged: Record<string, unknown> = message as Record<string, unknown>): void {
    this.log("client_to_server", logged);
    this.connection?.send(JSON.stringify(message));
  }

  /** Resolves true once `predicate` holds, false after `timeoutMs`; also returns early when the call stops. */
  private waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    return this.until(() => predicate() || this.stopReason() !== null, timeoutMs).then(() => predicate());
  }

  /** Resolves true once `predicate` holds, false after `timeoutMs`. Re-checked on every message and on close. */
  private until(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (value: boolean) => {
        this.waiters.delete(check);
        clearTimeout(timer);
        resolve(value);
      };
      const check = () => {
        if (predicate()) done(true);
      };
      this.waiters.add(check);
      const timer = setTimeout(() => done(predicate()), timeoutMs);
    });
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  private rel(at: number): number {
    return Math.round((at - this.startedAt) * 10) / 10;
  }

  private log(direction: LogEntry["direction"], payload: Record<string, unknown>): void {
    this.o.log?.({ seq: this.seq++, at: new Date().toISOString(), t: this.rel(this.clock.now()), direction, payload });
  }

  private note(line: string): void {
    this.o.narrate?.(`${(this.rel(this.clock.now()) / 1000).toFixed(2).padStart(7)} s  ${line}`);
  }
}

/**
 * The text of the reply the line's wait accepted: the first to finish after
 * the confirmation of the line's end of turn, or, when an `end_call` ended
 * the wait, the last to finish. Reply k is the one the k-th AgentAudioDone
 * ends, so its texts are the ones that arrived after k - 1 of them. Null
 * when it had none.
 */
function acceptedReplyTexts(rec: TurnRecord): string[] | null {
  const accepted = rec.doneAtConfirmation !== null && rec.agentAudioDone > rec.doneAtConfirmation ? rec.doneAtConfirmation + 1 : rec.agentAudioDone;
  const texts = rec.agentTexts.filter((_, i) => rec.agentTextReplies[i] === accepted - 1);
  return texts.length > 0 ? texts : null;
}

function record(index: number, expected: string | null, say: string | null): TurnRecord {
  return {
    index,
    expected,
    say,
    userTranscripts: [],
    agentTexts: [],
    agentTextReplies: [],
    replyTexts: null,
    thinking: 0,
    userStartedSpeaking: 0,
    warnings: [],
    functionCalls: [],
    latency: emptyTurnLatency(),
    latencyExtra: {},
    endOfTurn: [],
    agentStartedSpeaking: null,
    agentAudio: [],
    agentAudioBytes: 0,
    utteranceStartedAt: null,
    utteranceEndedAt: null,
    firstAgentAudioAt: null,
    agentAudioDoneAt: null,
    agentAudioDone: 0,
    repliesDuringLine: 0,
    lineEnded: false,
    doneAtConfirmation: null,
    replyStartedAt: null,
    replyBytes: 0,
    decision: null,
    sessionEnded: false,
    sessionProblem: null,
    timedOut: false,
  };
}
