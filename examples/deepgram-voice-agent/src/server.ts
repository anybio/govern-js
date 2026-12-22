// The HTTP service the platform calls.
//
//   POST /v1/chat/completions/:conversationId   OpenAI Chat Completions in, the gated reply out
//   POST /v1/chat/completions                   the same, with the id in `x-govern-conversation`
//   GET  /sessions/:conversationId              { conversationId, ended, endedBy, turns, lastDecision, decisions, endReason, endStatus }
//   POST /sessions/:conversationId/close        the client's { close, stage, code? }; the service records the end once
//   GET  /healthz
//
// Every route but /healthz needs `authorization: Bearer <THINK_SERVICE_TOKEN>`.
// The reply is buffered until the gate decides: no token leaves before the
// decision, in either response form.
//
// The end of the conversation: when the agent session closes, the client
// says how (`src/close.ts`), and the service maps that, with what it knows
// of the conversation, to one reason, and records it with
// `govern.endConversation`, once. A second close report changes nothing and
// is answered with the first.

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";

import { Govern, GovernApiError, GovernConflictError, MAX_TURN_REF_CHARS, RESERVED_TURN_ID_PREFIX } from "@anybio/govern";
import type { LanguageModelV4 } from "@ai-sdk/provider";

import { BadCloseReport, endDetail, endReasonFor, parseCloseReport, type CloseReport, type EndFacts } from "./close";
import type { ServiceConfig } from "./config";
import { CONVERSATION_ID, MAX_CONVERSATION_ID_CHARS } from "./limits";
import { jsonLogger, type Logger } from "./log";
import { thinkModel } from "./model";
import {
  BadRequest,
  MAX_MESSAGES,
  assistantCount,
  completionEvents,
  completionJson,
  earlierUserLineCount,
  lastUserText,
  parseChatRequest,
  toModelMessages,
  type ChatRequest,
  type Reply,
} from "./openai";
import { EarlyCloses, SessionStore, StoreFull, endView, freshTurnId, rememberResult, sessionView, type EarlyClose, type EndStatus, type Session, type SessionEnd } from "./sessions";
import { createThink, describe, turnIdFor, turnRefFor, type TurnOutcome } from "./think";

/**
 * Conversation ids are minted by the client (a UUID is ideal); kept to a URL-
 * and log-friendly set (`CONVERSATION_ID` in limits.ts, which the call
 * clients read too). The bound is what leaves room in the API's `turn_ref`
 * for a colon and the longest turn number; checked here against the SDK's
 * constant, so the two cannot drift. Every composed turn id stays well
 * inside the API's 187 and 206 caps.
 */
if (MAX_CONVERSATION_ID_CHARS !== MAX_TURN_REF_CHARS - ":".length - String(MAX_MESSAGES + 1).length) {
  throw new Error("MAX_CONVERSATION_ID_CHARS no longer leaves room for a turn number in the API's turn_ref");
}
const MAX_BODY_BYTES = 1_000_000;
const END_CALL = "end_call";

export interface ServiceOverrides {
  /** A `fetch` for the Govern client (tests watch the requests through it). */
  fetch?: typeof fetch;
  model?: LanguageModelV4;
  log?: Logger;
}

export interface Service {
  server: Server;
  govern: Govern;
  sessions: SessionStore;
  /** Resolves when every outcome report started so far has finished. */
  settled(): Promise<void>;
  /** Stop accepting requests and report anything still owed. */
  close(): Promise<void>;
}

export function createService(config: ServiceConfig, overrides: ServiceOverrides = {}): Service {
  const log = overrides.log ?? jsonLogger;
  const model = overrides.model ?? thinkModel(config);
  const govern = new Govern({
    apiKey: config.governKey,
    application: config.governApplication,
    ...(config.governBaseUrl ? { baseUrl: config.governBaseUrl } : {}),
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    timeoutMs: config.governTimeoutMs,
    // One attempt per call: a transport retry with backoff does not fit a
    // voice turn. A failed call falls to the SDK's rule (enforce holds).
    maxRetries: 0,
    holdMessage: config.holdLine,
    onEvent: (event) => {
      // Events carry ids, codes and statuses, never content.
      if (event.type === "degraded" || event.type === "error") log(`govern_${event.type}`, { ...event });
    },
  });
  const sessions = new SessionStore(config.maxSessions);
  const think = createThink({ govern, model, config, log });
  const tokenDigest = digest(config.token);
  /** Outcome reports in progress. They run outside the conversation's queue, so the next turn does not wait for them. */
  const settling = new Set<Promise<void>>();

  const authorized = (req: IncomingMessage): boolean => {
    const header = req.headers.authorization ?? "";
    if (!header.startsWith("Bearer ")) return false;
    return timingSafeEqual(digest(header.slice(7).trim()), tokenDigest);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      // A request the caller abandoned is not an error, and has no one left to answer.
      if (error instanceof RequestAborted || res.destroyed) return;
      log("request_error", { error: describe(error) });
      if (!res.headersSent) sendJson(res, 500, errorBody("Internal error", "server_error"));
      else res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = performance.now();
    const arrivedAt = Date.now();
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/healthz") return sendJson(res, 200, { ok: true });
    if (!authorized(req)) {
      return sendJson(res, 401, errorBody("Missing or invalid bearer token", "authentication_error"), { "www-authenticate": "Bearer" });
    }

    const sessionMatch = path.match(/^\/sessions\/([^/]+)\/?$/);
    if (sessionMatch) {
      if (method !== "GET") return sendJson(res, 405, errorBody("Method not allowed", "invalid_request_error"));
      const id = decodeSegment(sessionMatch[1]);
      if (id === undefined) return sendJson(res, 400, errorBody("The conversation id is not valid percent-encoding.", "invalid_request_error"));
      const session = sessions.get(id);
      if (!session) return sendJson(res, 404, errorBody("No such conversation", "not_found"));
      return sendJson(res, 200, sessionView(session));
    }

    const closeMatch = path.match(/^\/sessions\/([^/]+)\/close\/?$/);
    if (closeMatch) {
      if (method !== "POST") return sendJson(res, 405, errorBody("Method not allowed", "invalid_request_error"));
      const id = decodeSegment(closeMatch[1]);
      if (id === undefined) return sendJson(res, 400, errorBody("The conversation id is not valid percent-encoding.", "invalid_request_error"));
      let report: CloseReport;
      try {
        report = parseCloseReport(await readJson(req));
      } catch (error) {
        if (error instanceof BodyTooLarge) {
          res.once("finish", () => req.destroy());
          return sendJson(res, 413, errorBody("Request body too large", "invalid_request_error"), { connection: "close" });
        }
        if (error instanceof SyntaxError) return sendJson(res, 400, errorBody("The body must be valid JSON.", "invalid_request_error"));
        if (error instanceof BadCloseReport) return sendJson(res, 400, errorBody(error.message, "invalid_request_error"));
        throw error;
      }
      /**
       * A close with no conversation to end yet is kept for a while, since
       * the platform's request for the patient's first turn can still land
       * after it; only for an id a think request can carry.
       */
      const keepEarly = (): void => {
        if (conversationIdProblem(id) !== null) return;
        const kept = closedEarly.remember(id, report, (arriving.get(id) ?? 0) > 0, Date.now());
        log("close_before_first_turn", { conversation_id: id, close: kept.report.close, stage: kept.report.stage, code: kept.report.code, reason: kept.reason });
      };
      let session = sessions.get(id);
      if (!session && (arriving.get(id) ?? 0) > 0) {
        // The patient's first turn is still arriving, its body being read: the
        // close opens its conversation, so that request finds the end and is
        // never decided.
        try {
          session = sessions.open(id).session;
        } catch (error) {
          if (!(error instanceof StoreFull)) throw error;
          // No room now: kept, so the request finds the close when it gets a place.
          keepEarly();
          return sendJson(res, 503, errorBody("The service has no room for another conversation", "server_error"), { "retry-after": "5" });
        }
      }
      if (!session) {
        // A call that closed before the patient's first turn reached this service: nothing to end yet.
        keepEarly();
        return sendJson(res, 404, errorBody("No such conversation", "not_found"));
      }
      // A close kept from before the conversation had a session decides, as a first close does.
      const early = session.end === null ? closedEarly.take(id, Date.now()) : undefined;
      await endConversation(session, early ?? report).done;
      return sendJson(res, 200, { conversationId: session.conversationId, ...endView(session) });
    }

    const completionMatch = path.match(/^\/v1\/chat\/completions(?:\/([^/]+))?\/?$/);
    if (!completionMatch) return sendJson(res, 404, errorBody("Not found", "not_found"));
    if (method !== "POST") return sendJson(res, 405, errorBody("Method not allowed", "invalid_request_error"));

    const fromPath = completionMatch[1] ? decodeSegment(completionMatch[1]) : "";
    if (fromPath === undefined) return sendJson(res, 400, errorBody("The conversation id is not valid percent-encoding.", "invalid_request_error"));
    const conversationId = fromPath || headerValue(req, "x-govern-conversation") || "";
    const idProblem = conversationIdProblem(conversationId);
    if (idProblem) return sendJson(res, 400, errorBody(idProblem, "invalid_request_error"));

    // Counted from the moment it arrives, its body still streaming: a close
    // that lands meanwhile finds the patient's turn pending.
    arrive(conversationId);
    try {
      await answerCompletion(req, res, conversationId, startedAt, arrivedAt);
    } finally {
      depart(conversationId);
    }
  }

  /** A think request for a conversation: the body read, the turn decided on the conversation's queue, the reply written. */
  async function answerCompletion(req: IncomingMessage, res: ServerResponse, conversationId: string, startedAt: number, arrivedAt: number): Promise<void> {
    let chat: ChatRequest;
    try {
      chat = parseChatRequest(await readJson(req));
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        // Answer, then drop the connection: the rest of the body is not read.
        res.once("finish", () => req.destroy());
        return sendJson(res, 413, errorBody("Request body too large", "invalid_request_error"), { connection: "close" });
      }
      // Fixed text: a JSON parser's message can quote the body, and the body is the patient's words.
      if (error instanceof SyntaxError) return sendJson(res, 400, errorBody("The body must be valid JSON.", "invalid_request_error"));
      if (error instanceof BadRequest) return sendJson(res, 400, errorBody(error.message, "invalid_request_error"));
      throw error;
    }
    const utterance = lastUserText(chat.messages);
    if (utterance === undefined) return sendJson(res, 400, errorBody("messages must include a user message", "invalid_request_error"));

    // The platform drops a request when the patient keeps talking; stop work on it.
    const hungUp = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) hungUp.abort(new Error("the platform closed the request"));
    });

    let session: Session;
    try {
      session = sessions.open(conversationId).session;
    } catch (error) {
      if (!(error instanceof StoreFull)) throw error;
      log("store_full", { conversation_id: conversationId, sessions: sessions.size });
      return sendJson(res, 503, errorBody("The service has no room for another conversation", "server_error"), { "retry-after": "5" });
    }
    // The client's close landed before this conversation had a session: the
    // end goes out with that close's facts, and this request is answered as
    // one after the close.
    const early = session.end === null ? closedEarly.take(conversationId, Date.now()) : undefined;
    if (early) endConversation(session, early);
    // The turn number comes from the history: a speculative request and the
    // one the patient hears share it, so they share the turn's reference too.
    const turn = assistantCount(chat.messages) + 1;
    const turnRef = turnRefFor(session, turn);
    const baseTurnId = turnIdFor(session, turn, utterance);
    const patientRef = headerValue(req, "x-govern-patient-ref");
    const offersEndCall = config.endCallTool && chat.toolNames.includes(END_CALL);
    const modelId = model.modelId;

    /**
     * The client has said the call closed. A request the platform sends
     * after that (its think request is server to server, and often lands
     * after the client's close on a hang-up) is answered and never decided,
     * so no decision lands after the recorded end: the line the session
     * ended on when it ended, else nothing.
     */
    const answerAfterClose = async (): Promise<void> => {
      const afterTool = chat.messages[chat.messages.length - 1]?.role === "tool";
      const onPause = session.endedBy === "paused";
      const spoke = !session.ended || afterTool ? "nothing" : onPause ? "holding_line" : "emergency_line";
      const spoken = spoke === "nothing" ? "" : onPause ? config.holdLine : config.emergencyLine;
      const written = await writeReply(res, chat, reply(modelId, spoken, false));
      log("turn_after_close", { conversation_id: conversationId, turn_id: baseTurnId, spoke, written });
    };
    /** The platform asked again for a turn whose reply was written: the same reply, nothing new decided. */
    const replayTurn = async (replay: TurnOutcome): Promise<void> => {
      const written = await writeReply(res, chat, reply(modelId, replay.spoken, offersEndCall && replay.endsSession));
      log("turn_replayed", { conversation_id: conversationId, turn_id: replay.summary.turnId, path: replay.summary.path, written });
    };
    // At once, not behind the end on the queue: the end can take as long as the API's answer, and the platform does not wait that long.
    if (session.end) {
      const replay = session.results.get(baseTurnId);
      return replay ? replayTurn(replay) : answerAfterClose();
    }

    session.inFlight += 1;
    try {
      await enqueue(session, async () => {
        const replay = session.results.get(baseTurnId);
        if (replay) return replayTurn(replay);

        // Queued before the close, and reached after it: answered the same way.
        if (session.end) return answerAfterClose();

        if (session.ended) {
          // The call is ending: the patient was routed to a person, or
          // automation is paused for them. The model is not asked again. A
          // function result for `end_call` gets an empty reply; anything the
          // patient says gets the line the session ended on again.
          const afterTool = chat.messages[chat.messages.length - 1]?.role === "tool";
          const onPause = session.endedBy === "paused";
          const spoken = afterTool ? "" : onPause ? config.holdLine : config.emergencyLine;
          const written = await writeReply(res, chat, reply(modelId, spoken, offersEndCall && !afterTool));
          const spoke = afterTool ? "nothing" : onPause ? "holding_line" : "emergency_line";
          log("turn_after_end", { conversation_id: conversationId, turn_id: baseTurnId, spoke, written });
          return;
        }

        // An earlier request for this turn reached the gate but its reply was
        // never written (the platform hung up): this attempt takes a new id.
        const turnId = freshTurnId(session, baseTurnId);
        let outcome: TurnOutcome;
        let settle: (written: boolean) => Promise<void>;
        try {
          const { system, messages } = toModelMessages(chat.messages);
          const run = await think.runTurn({
            session,
            turnId,
            turn,
            turnRef,
            system: system ?? config.prompt,
            messages,
            lastUserText: utterance,
            earlierLines: earlierUserLineCount(chat.messages),
            patientRef,
            startedAt,
            arrivedAt,
            signal: hungUp.signal,
          });
          outcome = run.outcome;
          settle = run.settle;
        } catch (error) {
          // Fixed text only: whatever failed, no model text goes out. (A
          // failure inside the turn is answered by the turn itself, with its
          // reports still settled; this catches the rest.)
          log("turn_error", { conversation_id: conversationId, turn_id: turnId, error: describe(error) });
          await writeReply(res, chat, reply(modelId, config.holdLine, false));
          return;
        }

        session.turns += 1;
        session.lastDecision = outcome.summary;
        if (outcome.summary.path === "paused") session.paused = true;
        let written = false;
        try {
          written = await writeReply(res, chat, reply(modelId, outcome.spoken, offersEndCall && outcome.endsSession, outcome.usage));
        } finally {
          // Only a reply that went out is replayed. A request the platform hung
          // up on leaves nothing behind, so the same turn sent again is decided again.
          if (written) rememberResult(session, baseTurnId, outcome);
          // Whatever the write did, every decision of the turn is answered.
          // Turn work: the conversation's end waits for it.
          void track(
            session,
            settle(written).then(() => log("turn", turnLog(session, outcome, written))),
            "turn",
          );
        }
      });
    } finally {
      session.inFlight -= 1;
    }
  }

  /** Requests for one conversation run in arrival order, so turns never interleave. */
  function enqueue(session: Session, work: () => Promise<void>): Promise<void> {
    const next = session.queue.then(work);
    session.queue = next.catch(() => {});
    return next;
  }

  /**
   * Tracked for `close()`, and on the session so the store does not drop it
   * while a gate call is still running or reports are not yet sent. A
   * turn's settling (`"turn"`) is also kept on the session's `turnWork`,
   * which the conversation's end waits for.
   */
  function track(session: Session, pending: Promise<void>, kind: "turn" | "end" = "end"): Promise<void> {
    session.settling += 1;
    const tracked: Promise<void> = pending
      .catch((error: unknown) => log("settle_error", { error: describe(error) }))
      .finally(() => {
        settling.delete(tracked);
        session.turnWork.delete(tracked);
        session.settling -= 1;
      });
    settling.add(tracked);
    if (kind === "turn") session.turnWork.add(tracked);
    return tracked;
  }

  /** Closes that landed before any request of their conversation, kept for a while (`EarlyCloses`). */
  const closedEarly = new EarlyCloses();

  /** Requests for each conversation from their arrival to their answer, the body still being read included. */
  const arriving = new Map<string, number>();
  function arrive(conversationId: string): void {
    arriving.set(conversationId, (arriving.get(conversationId) ?? 0) + 1);
  }
  function depart(conversationId: string): void {
    const left = (arriving.get(conversationId) ?? 1) - 1;
    if (left > 0) arriving.set(conversationId, left);
    else arriving.delete(conversationId);
  }

  /**
   * Records the conversation's end, once: the first close report decides the
   * reason (`endReasonFor`), and every later report gets the same end. The
   * call runs on the conversation's queue, after any request that had
   * started being decided, and after every turn's settling: a late decision
   * of a request the platform hung up on, and every outcome report, reach the
   * API before the end. A request that starts after the close is answered
   * and never decided. It is tracked like an outcome report, so the store
   * keeps the conversation and `close()` waits for it. Whether a request was
   * still being answered (arrived, its body still being read included) is
   * read when the close arrives; how the session ended (an emergency, a
   * pause) is read once the turns before the end are done, since one of
   * them can end it. One call, whatever the answer: a failure is logged and
   * the status says so.
   *
   * A close kept from before the conversation had a session
   * (`closedEarly`) goes out with its own facts: its report, its time, and
   * whether a request was arriving when it landed.
   */
  function endConversation(session: Session, close: CloseReport | EarlyClose): SessionEnd {
    if (session.end) return session.end;
    const early = "report" in close ? close : null;
    const report = "report" in close ? close.report : close;
    const requestPending = early ? early.requestPending : session.inFlight > 0 || (arriving.get(session.conversationId) ?? 0) > 0;
    const at = early ? early.at : new Date();
    const factsNow = (): EndFacts => ({ endedBy: session.endedBy, paused: session.paused, requestPending, report });
    const end: SessionEnd = { reason: endReasonFor(factsNow()), status: "sending", done: Promise.resolve(), doneAt: null };
    session.closed = report;
    session.end = end;
    end.done = track(
      session,
      enqueue(session, async () => {
        // The turns before the end settle first: their late decisions are filed and their reports on the wire, then landed.
        while (session.turnWork.size > 0) await Promise.allSettled([...session.turnWork]);
        await new Promise((resolve) => setImmediate(resolve));
        await govern.flushReports();
        const facts = factsNow();
        end.reason = endReasonFor(facts);
        const fields = { conversation_id: session.conversationId, reason: end.reason, close: report.close, stage: report.stage, code: report.code };
        try {
          const result = await govern.endConversation(session.conversationId, { reason: end.reason, at, detail: endDetail(facts) });
          end.status = result.recorded ? "recorded" : "already_recorded";
        } catch (error) {
          end.status = endStatusOf(error);
          // An API with no end route is not a failure of this call: one line says so, and the run goes on.
          const answer = error instanceof GovernApiError ? { http_status: error.status, kind: error.kind, error_code: error.code } : { http_status: null, kind: null, error_code: null };
          log(end.status === "unsupported" ? "conversation_end_unsupported" : "conversation_end_failed", {
            ...fields,
            status: end.status,
            ...answer,
            error: describe(error),
          });
          return;
        }
        log("conversation_end", { ...fields, status: end.status });
      }).finally(() => {
        // The store keeps a closed conversation for its grace (`CLOSED_GRACE_MS`) from here.
        end.doneAt = Date.now();
      }),
    );
    return end;
  }

  async function settled(): Promise<void> {
    while (settling.size > 0) await Promise.allSettled([...settling]);
    // Every settled turn has put its reports on the wire; this waits for them to land.
    await govern.flushReports();
    // A report that failed reaches `onError` a few promise callbacks after it leaves the wire.
    await new Promise((resolve) => setImmediate(resolve));
  }

  return {
    server,
    govern,
    sessions,
    settled,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await settled();
    },
  };
}

/**
 * Where an end the API refused stands. A 404 with the API's code is a
 * conversation it never evaluated; a 404 with no code is a server without
 * the end route, which this example tolerates (`unsupported`).
 */
function endStatusOf(error: unknown): EndStatus {
  if (error instanceof GovernConflictError) return "conflict";
  if (!(error instanceof GovernApiError) || error.status !== 404) return "failed";
  if (error.code === "conversation_not_found") return "not_evaluated";
  // A server without the route: a 404 with no code, its kind the API's not-found or none. Any other 404 is a failure to look into.
  return error.code === null && (error.kind === null || error.kind === "NOT_FOUND_ERROR") ? "unsupported" : "failed";
}

/** Why a conversation id cannot be used, or null. The API's limits apply to the ids composed from it. */
function conversationIdProblem(conversationId: string): string | null {
  if (!CONVERSATION_ID.test(conversationId)) {
    return `A conversation id is required in the path or x-govern-conversation: 1 to ${MAX_CONVERSATION_ID_CHARS} of A-Z a-z 0-9 . _ -`;
  }
  // Turn ids start with the conversation id and a colon; the API reserves `govern:` for its own rows.
  if (`${conversationId}:`.startsWith(RESERVED_TURN_ID_PREFIX)) return "The conversation id is reserved.";
  return null;
}

function decodeSegment(segment: string | undefined): string | undefined {
  try {
    return decodeURIComponent(segment ?? "");
  } catch {
    return undefined;
  }
}

function reply(model: string, content: string, endCall: boolean, usage = { input: 0, output: 0 }): Reply {
  return { model, content, toolCalls: endCall ? [END_CALL] : [], usage };
}

function turnLog(session: Session, outcome: TurnOutcome, written: boolean): Record<string, unknown> {
  const s = outcome.summary;
  return {
    conversation_id: session.conversationId,
    turn_id: s.turnId,
    turn: s.turn,
    turn_ref: s.turnRef,
    path: s.path,
    spoke: s.spoke,
    ended: s.ended,
    ended_by: session.endedBy,
    fallback: s.fallback,
    holding_line_reason: s.holdingLineReason,
    inbound_screened: s.inboundScreened,
    written,
    decisions: s.attempts.map((a) => ({
      attempt: a.attempt,
      decision_id: a.decisionId,
      decision: a.decision,
      mode: a.mode,
      reasons: a.reasons,
      degraded: a.degraded,
      replayed: a.replayed,
      route_to_human: a.routeToHuman,
      inbound_flags: a.inboundFlags,
      retry_of: a.retryOf,
      supersedes: a.supersedes,
      refused: a.refused,
      applied: a.applied,
    })),
    latency_ms: s.latencyMs,
  };
}

/** Writes the reply in the form the request asked for. Resolves whether it was handed to the connection. */
function writeReply(res: ServerResponse, chat: ChatRequest, body: Reply): Promise<boolean> {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) return resolve(false);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    res.once("finish", () => finish(true));
    res.once("close", () => finish(res.writableFinished));
    if (chat.stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      for (const event of completionEvents(body)) res.write(event);
      res.end();
    } else {
      const json = completionJson(body);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(json) });
      res.end(json);
    }
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.destroyed || res.writableEnded) return;
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(json);
}

function errorBody(message: string, type: string) {
  return { error: { message, type, code: null } };
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

class BodyTooLarge extends Error {}
class RequestAborted extends Error {}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const fail = (error: Error) => {
      if (done) return;
      done = true;
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Stop reading; the caller answers 413 and then closes the connection.
        req.off("data", onData);
        req.pause();
        fail(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    req.on("aborted", () => fail(new RequestAborted()));
    req.on("error", () => fail(new RequestAborted()));
  });
}
