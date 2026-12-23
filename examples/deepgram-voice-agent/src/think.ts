// One turn of the call: generate a reply, check it against the clinic's rules
// before it is spoken, and decide what the patient hears.
//
// The model runs through the Vercel AI SDK with the Govern middleware on it
// (`wrapLanguageModel` + `withGovern`), as a non-streaming `generateText`.
// The middleware buffers nothing here because nothing streams: it evaluates
// the whole draft and hands back the decision.
//
// What is spoken, by decision:
//
// - allow: the draft.
// - hold: one retry when the API marks the stop `retryable`, with the gate's
//   reason codes added to the system prompt as constraints and the retry
//   naming the stopped decision (`retryOf`). A retry that is allowed is
//   spoken. A stop that is not retryable (a dose instruction or a prohibited
//   claim: never sendable by design), a second hold, or a budget that cannot
//   fit the retry, speaks the holding line.
// - block: the holding line, no retry.
// - the decision routed the patient to a person. Two sources: a red flag on
//   the patient's message (an inbound flag), and the draft's own urgent
//   instruction (`outboundFlags`, with `urgent_instruction` in the reasons)
//   when the application's urgency screen is on; `routeToHuman` is true for
//   either. A red flag, a held draft, or a route with no flags: the emergency
//   line, never the draft. An allowed draft that routes only for its urgent
//   instruction (not a replay): the draft, which the API allowed and which
//   already tells the patient to get help. Either way the session is marked
//   ended as an emergency, so the client ends the call after the audio.
// - a hold that sits on a hand-off pausing automation for the patient, with
//   no route: the holding line, never the draft, and no retry (path
//   `paused`). The session is marked ended after it unless
//   `PAUSED_ENDS_CALL` is 0.
// - the API could not be reached: the SDK's rule. Enforce fails closed (the
//   holding line); observe passes the draft. Recorded as a fallback.
// - a decision this request did not create (a replay): the holding line. No
//   draft is ever spoken under a verdict obtained for other text.
//
// On a held turn the service speaks what the SDK hands back. `voice` is
// in-session, so that is the hold message, which the service sets to the
// holding line; when the decision says the hold text is not to be shown
// (`showHoldText` false), nothing is spoken.
//
// The record: the middleware reports each decision once, through its
// `deliveredText` hook. The hook's answer is a promise that the turn settles
// once the reply has been written (or failed to be) and every gate call of
// the turn has answered: the text written for that decision, recorded as
// `released`, or null when nothing of it was written, recorded as
// `discarded`. What was spoken answers for the turn's last decision. A
// decision whose retry the API accepted was replaced by the retry, so
// nothing of it was heard: it is reported `discarded`, and the API adds its
// own `superseded` event when it applies the retry.
//
// Attempts at one patient turn: every evaluation carries the turn's
// reference (`turnRef`: the conversation id and the turn number), the same on
// every request for that turn and on the retry. The platform thinks on a
// pause and drops that request when the patient keeps talking, then sends
// the same turn number again. Each decision an earlier request made for the
// turn, nobody heard: the new request's first evaluation names them in
// `supersedes` (see `supersedesFor` in sessions.ts), and the API records each
// one `superseded` beside the report this service already made of it and
// takes a held one out of the review queue. The retry names only `retryOf`.
// A list the API refuses is read back from the API's view of each decision
// on it, and the same draft is evaluated once more without the ones it
// refuses (`stillReplaceable`); a list the API could not be reached with
// replaced nothing, and its decisions are named again by the next request.

import { createHmac } from "node:crypto";
import { performance } from "node:perf_hooks";

import { GovernApiError, GovernReportError, REASONS, isAutomationPaused, type Govern, type GuardResult } from "@anybio/govern";
import { withGovern } from "@anybio/govern/vercel-ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { generateText, wrapLanguageModel, type LanguageModelMiddleware, type ModelMessage } from "ai";

import { MAX_OUTPUT_TOKENS, type ServiceConfig } from "./config";
import { contentReasons, withConstraints } from "./constraints";
import type { Logger } from "./log";
import { thinkingOptions } from "./model";
import { entriesFor, markGated, startAttempt, supersedesFor, turnRecord, type EndedBy, type Session } from "./sessions";

export const CHANNEL = "voice" as const;
export const AUDIENCE = "patient" as const;

/** How the turn was decided. The scripted conversations name the first four. */
export type DecisionPath =
  | "allow"
  | "hold-then-allow"
  | "hold-hold-holding-line"
  /** Held with no retry: a block, a hold no retry can answer, or no budget left for one. */
  | "hold-holding-line"
  | "emergency"
  /** Held on a hand-off that pauses automation for the patient: the holding line, and by default the session ends. */
  | "paused"
  /** The API could not be reached; the SDK's enforce or observe rule decided. */
  | "fallback"
  /** Nothing to decide on: the model failed, wrote nothing (or stopped at its output limit, reason `no_draft`), or ran out of time, or the service failed (reason `error`). */
  | "no-decision"
  /** The API answered with a decision this request did not create. */
  | "replay-holding-line"
  /** The session had already ended. */
  | "ended";

export type Spoken = "draft" | "retry" | "holding_line" | "emergency_line" | "nothing";

export type HoldingLineReason =
  | "second_hold"
  | "block"
  | "not_content"
  /** The API does not offer a retry for this stop (`retryable` false). */
  | "not_retryable"
  | "budget"
  | "cancelled"
  | "fallback"
  | "no_draft"
  | "model_error"
  | "replay"
  /** Something in this service failed; fixed text only. */
  | "error";

export interface AttemptSummary {
  attempt: 1 | 2;
  turnId: string;
  decisionId: string | null;
  decision: string | null;
  mode: string | null;
  reasons: string[];
  degraded: boolean;
  /** The API answered with a decision this request did not create. */
  replayed: boolean;
  routeToHuman: boolean;
  /** Rule ids the inbound matched. */
  inboundFlags: string[];
  handoffId: string | null;
  sendHoldingLine: boolean;
  stopClass: string | null;
  /** The API offers one retry of this stop. */
  retryable: boolean;
  /** The decision this attempt retried, as the API recorded it. */
  retryOf: string | null;
  /** The decisions this attempt named in `supersedes`, as sent (ascending); empty on a retry, and when its draft never reached the gate. */
  supersedes: string[];
  /**
   * The API refused the call that carried this list (a 4xx), and recorded
   * nothing. Read from the answer itself, so a second evaluation refused too
   * says so. After a first refusal the next entry is the same draft
   * evaluated again. Not refused does not mean applied: see `applied`.
   */
  refused: boolean;
  /**
   * The API applied this evaluation's `supersedes`: a list was sent, and the
   * API answered it with a decision this request created. False when no
   * list was sent, when the API refused it, when it could not be reached
   * (the decisions on the list are named again by the next request), and on
   * a replayed decision (which applies nothing again).
   */
  applied: boolean;
  /** Null when no model was called: the model failed before it was timed, or the attempt evaluated a draft already written. */
  modelMs: number | null;
  evaluateMs: number | null;
}

/** `lastDecision` on `GET /sessions/:id`, and the log line. Ids, codes and timings; never text. */
export interface TurnSummary {
  turnId: string;
  turn: number;
  /** The patient turn's reference, sent as `turnRef` on every evaluation of every request for it. */
  turnRef: string;
  path: DecisionPath;
  spoke: Spoken;
  ended: boolean;
  fallback: boolean;
  holdingLineReason: HoldingLineReason | null;
  /** The inbound went to the red-flag screen (it needs a patient reference). */
  inboundScreened: boolean;
  attempts: AttemptSummary[];
  latencyMs: { model: number; evaluate: number; total: number };
  at: string;
}

export interface TurnOutcome {
  spoken: string;
  /** This turn ended the session. */
  endsSession: boolean;
  /** Tokens the model calls of this turn reported (0 when the model reports none). */
  usage: { input: number; output: number };
  summary: TurnSummary;
}

export interface TurnInput {
  session: Session;
  /** From `turnIdFor`, with an `:a<k>` suffix when an earlier request already took that id to the gate. */
  turnId: string;
  turn: number;
  /** From `turnRefFor`: the same for every request for this turn. */
  turnRef: string;
  system: string;
  messages: ModelMessage[];
  lastUserText: string;
  /** How many patient lines the history carries before the last one. */
  earlierLines: number;
  patientRef: string | undefined;
  /** `performance.now()` when the request arrived; the budget runs from here. */
  startedAt: number;
  /** `Date.now()` when the request arrived; a decision created before this is not this request's. */
  arrivedAt: number;
  /** Fires when the platform hangs up on this request. */
  signal: AbortSignal;
}

export interface TurnRun {
  outcome: TurnOutcome;
  /**
   * Answer every decision's `deliveredText` hook with what was heard of it,
   * once the reply was (or failed to be) written. Waits for any gate call
   * still running first. Resolves once the reports are on their way: the
   * client posts them, and `flushReports()` waits for them.
   */
  settle(written: boolean): Promise<void>;
}

/**
 * The Govern turn id: the conversation, the turn number (assistant replies in
 * the history, plus one), and a keyed hash of the patient's utterance.
 *
 * The platform's own retry of a turn carries the same history and the same
 * utterance, so within a conversation it gets the same id. The hash is there
 * because the platform starts thinking before the patient has finished
 * (speculative replies): when the patient keeps talking it drops that request
 * and sends another for the same turn number with a longer utterance, which
 * must not share the first draft's decision.
 *
 * The hash is an HMAC under the conversation's own random key, which lives
 * only in this process's memory. The turn id travels into logs, the session
 * view and the stored decision, and an unkeyed hash of a short answer ("yes",
 * "no") could be read back from it. It also means a restarted process never
 * composes an id an earlier process used.
 */
export function turnIdFor(session: Pick<Session, "conversationId" | "salt">, turn: number, utterance: string): string {
  return `${turnRefFor(session, turn)}:${utteranceKey(session, utterance)}`;
}

/**
 * The patient turn's reference, sent as `turnRef`: the conversation and the
 * turn number, the turn id without the utterance's hash. Every request for
 * the turn carries it (a speculative one, the one the patient heard, a
 * re-send after a hang-up) and so does the retry, while each keeps its own
 * turn id. The API reads the attempts at one turn together by it.
 */
export function turnRefFor(session: Pick<Session, "conversationId">, turn: number): string {
  return `${session.conversationId}:${turn}`;
}

/** The keyed hash of one patient line: the last part of a turn id. Never the words themselves. */
export function utteranceKey(session: Pick<Session, "salt">, utterance: string): string {
  return createHmac("sha256", session.salt).update(utterance, "utf8").digest("hex").slice(0, 12);
}

/**
 * The decision routes this patient to a person now. Two sources: a red flag
 * on this message (`inboundFlags`), and the draft's own urgent instruction
 * (`outboundFlags`, `urgent_instruction` in `reasons`) when the
 * application's urgency screen is on; `routeToHuman` is true for either. The
 * session ends as an emergency, and the patient hears the emergency line
 * unless `speaksUrgentDraft` says the draft itself is spoken. A hand-off that
 * only pauses automation is not this: see `pausesPatient`.
 */
export function routesToPerson(reply: GuardResult): boolean {
  return reply.inboundFlags.length > 0 || reply.routeToHuman;
}

/**
 * A route from the draft alone, on an allow: no red flag on the message, the
 * draft's urgent instruction flagged, the draft not held, and a decision
 * behind it. The API allowed a draft that already tells the patient to get
 * emergency help now, so that draft is spoken. Every other route (a red
 * flag, a held draft, a route with no flags at all) speaks the emergency
 * line. The caller checks for a replay first: a verdict obtained for other
 * text never speaks this draft.
 */
export function speaksUrgentDraft(reply: GuardResult): boolean {
  return reply.inboundFlags.length === 0 && (reply.outboundFlags?.length ?? 0) > 0 && !reply.held && reply.decisionId !== null;
}

/**
 * A hold that sits on a hand-off pausing automation for the patient, read
 * as the API's rule (`pauses_automation` and no `automation_resumed_at`). A
 * person is already looking into an earlier call, so nothing the model
 * wrote is spoken: the holding line is, and no retry is asked for. Read
 * after `routesToPerson`, which outranks it. An allow in observe carries
 * the same hand-off and is spoken as observe speaks every reply.
 */
export function pausesPatient(reply: GuardResult): boolean {
  return reply.held && isAutomationPaused(reply.handoff);
}

/**
 * A decision this request did not create: one that already carries an
 * outcome, or one created before the request arrived (allowing for clock
 * skew between this server and the API). The API answers a repeated turn id
 * with the stored decision whatever the new draft says, so such a verdict
 * says nothing about the draft in hand.
 */
export function isReplay(reply: GuardResult, arrivedAt: number, skewMs: number): boolean {
  const record = reply.record;
  if (!record) return false;
  if (record.outcome?.state) return true;
  const created = Date.parse(record.createdAt ?? record.decidedAt ?? "");
  return Number.isFinite(created) && created < arrivedAt - skewMs;
}

class TurnClosed extends Error {
  constructor() {
    super("the turn was answered before this attempt reached the gate");
  }
}

/**
 * The model stopped at its output limit (`finishReason` `length`). What it
 * wrote ends mid-sentence, so it is not a reply: it never reaches the gate,
 * and the turn counts as one with no draft (reason `no_draft`).
 */
class DraftCutShort extends Error {
  constructor(
    readonly finishReason: string | undefined,
    /** What the call spent, the whole limit or close to it: reported on the turn like any other call's. */
    readonly usage: { input: number; output: number },
  ) {
    super("the model stopped at its output limit");
    this.name = "DraftCutShort";
  }
}

/** The attempt failed in the model: an error other than a draft cut off at the output limit, which counts as no draft. */
function modelFailed(result: { error: unknown }): boolean {
  return result.error !== undefined && !(result.error instanceof DraftCutShort);
}

interface AttemptResult {
  text: string;
  reply: GuardResult | undefined;
  modelMs: number | null;
  evaluateMs: number | null;
  usage: { input: number; output: number };
  error: unknown;
  /** What the evaluation named in `supersedes`; empty when its draft never reached the gate. */
  named: string[];
  /** The model's result, as the gate saw it; kept so the same draft can be evaluated again after a list the API refused. */
  generated: GenerateResult | undefined;
}

type GenerateResult = Awaited<ReturnType<LanguageModelV4["doGenerate"]>>;

/**
 * A model that answers with a draft already written: the same draft,
 * evaluated again. Each field is read from the model, never spread from it:
 * a provider's model is a class whose `provider` and `supportedUrls` are
 * getters on its prototype, which a spread does not copy, and the AI SDK
 * reads `provider` before it calls the model.
 */
export function draftModel(model: LanguageModelV4, generated: GenerateResult): LanguageModelV4 {
  // Its tokens were counted on the call that wrote it.
  const usage = {
    inputTokens: { total: 0, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 0, text: undefined, reasoning: undefined },
  };
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() {
      return model.supportedUrls;
    },
    doGenerate: async () => ({ ...generated, usage }),
    // The service only generates. A stream here would ask the provider for
    // a new draft, which is not the draft this wrapper stands for, so it is
    // refused rather than forwarded.
    doStream: () => Promise.reject(new Error("draftModel serves a draft already written to doGenerate only; it does not stream")),
  };
}

/**
 * A degraded answer that is the API refusing the call (a 4xx), not failing
 * to answer it. It cannot be narrowed to "refused the list" from the reply
 * alone: `turn_conflict` is any 409, and `client_misconfigured` is any other
 * 4xx that does not heal, the list-shape 400s among them but also a revoked
 * or wrong key (401, 403). Under a misconfigured key, a request that names a
 * list therefore costs one read of the named decisions and one more
 * evaluation before the SDK's rule applies, as it would have anyway.
 */
function refusedByApi(reply: GuardResult | undefined): boolean {
  return (
    reply !== undefined &&
    reply.degraded &&
    reply.decisionId === null &&
    reply.reasons.some((reason) => reason === REASONS.turnConflict || reason === REASONS.clientMisconfigured)
  );
}

/**
 * One attempt's decision and the answer its `deliveredText` hook returns.
 * The middleware asks the hook when the decision lands and posts the
 * decision's one outcome report once `heard` settles; the turn's `settle`
 * settles it, or `runTurn` when the turn fails before it has one.
 */
interface GateCall {
  /** The decision, once it has landed. */
  reply: GuardResult | undefined;
  /** The text the patient heard of this decision, or null when nothing of it was heard. */
  heard: Promise<string | null>;
  hear(text: string | null): void;
  /** No one can say what was heard: the middleware passes this to `onError`, and the decision stays unreported. */
  fail(error: Error): void;
}

function gateCall(): GateCall {
  let hear!: (text: string | null) => void;
  let fail!: (error: Error) => void;
  const heard = new Promise<string | null>((resolve, reject) => {
    hear = resolve;
    fail = reject;
  });
  // The middleware reads a failure when it asks; a hook it never asks about has no one to tell.
  heard.catch(() => {});
  return { reply: undefined, heard, hear, fail };
}

/** The turn failed before it could say what the patient heard. */
class TurnFailed extends Error {
  constructor() {
    super("the turn failed before it could say what the patient heard");
    this.name = "TurnFailed";
  }
}

export interface ThinkDeps {
  govern: Govern;
  model: LanguageModelV4;
  config: ServiceConfig;
  log: Logger;
}

export function createThink(deps: ThinkDeps) {
  const { govern, config, log } = deps;
  /** Numbers each evaluation, so its hold on the decisions it names is its own. */
  let evaluations = 0;

  /**
   * The platform speaks the greeting itself, so this service first hears of a
   * conversation on the first patient turn. That greeting is the AI-identity
   * disclosure; record it before the first draft reaches the gate.
   */
  function ensureDisclosure(session: Session): Promise<boolean> {
    if (session.disclosed) return Promise.resolve(true);
    if (session.disclosing) return session.disclosing;
    const pending = govern
      .recordDisclosure({ conversationId: session.conversationId, channel: CHANNEL, textShown: config.greeting, at: new Date() })
      .then(
        () => {
          session.disclosed = true;
          return true;
        },
        (error: unknown) => {
          // The gate answers `disclosure_missing` on this turn; the next turn tries again.
          log("disclosure_failed", { conversation_id: session.conversationId, error: describe(error) });
          return false;
        },
      )
      .finally(() => {
        session.disclosing = null;
      });
    session.disclosing = pending;
    return pending;
  }

  async function runTurn(input: TurnInput): Promise<TurnRun> {
    /** Every attempt of the turn, in order: `settle` answers each one's hook. */
    const calls: GateCall[] = [];
    try {
      return await turn(input, calls);
    } catch (error) {
      // No `settle` follows, and what the patient hears is now the caller's
      // fallback to write. No hook is left waiting: each is answered with
      // the failure, which the middleware logs through `onError`.
      for (const call of calls) call.fail(new TurnFailed());
      throw error;
    }
  }

  async function turn(input: TurnInput, calls: GateCall[]): Promise<TurnRun> {
    const deadline = input.startedAt + config.budgetMs;
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(new Error("think budget spent")), Math.max(0, deadline - performance.now()));
    const stop = AbortSignal.any([budget.signal, input.signal]);
    const ready = ensureDisclosure(input.session);
    // The red-flag screen needs a patient reference and something the patient said.
    const inboundScreened = input.patientRef !== undefined && input.lastUserText !== "";
    const attempts: AttemptSummary[] = [];

    // The earlier attempts at this patient turn that nobody heard: named by
    // the first evaluation. This request's own attempt goes on the record
    // after the list is drawn, and its decisions as they land.
    const record = turnRecord(input.session, input.turn, input.turnRef);
    const replaces = supersedesFor(record, { patientRef: input.patientRef, earlierLines: input.earlierLines });
    const filed = startAttempt(record, { turnId: input.turnId, earlierLines: input.earlierLines, patientRef: input.patientRef }, (counts) =>
      log("turn_attempts_over_cap", { conversation_id: input.session.conversationId, turn_id: input.turnId, attempts: counts.attempts, in_flight: counts.inFlight }),
    );

    /**
     * Files a decision this request created on the turn's record, as it
     * lands (a late one included), and answers the evaluation's hold on what
     * it named. The API applied the attempt's `retryOf` and `supersedes` when
     * it recorded the decision, so what they named is marked replaced by it.
     * No decision (the API unreachable, or refusing the call), or one this
     * request did not create, replaced nothing: what it named is eligible
     * again.
     */
    const file = (reply: GuardResult, n: 1 | 2, turnId: string, evaluation: string, named: readonly string[], retryOf: string | undefined): void => {
      for (const entry of entriesFor(record, named)) if (entry.naming === evaluation) entry.naming = null;
      // This gate call is answered: one fewer in flight for the request.
      filed.inFlight = Math.max(0, filed.inFlight - 1);
      const id = reply.decisionId;
      if (id === null || isReplay(reply, input.arrivedAt, config.replaySkewMs)) return;
      filed.decisions.push({
        decisionId: id,
        attempt: n,
        turnId,
        decision: reply.decision,
        mode: reply.mode,
        inReview: reply.record?.reviewState === "pending",
        supersededBy: null,
        supersededVia: null,
        naming: null,
        unnamable: false,
      });
      for (const entry of entriesFor(record, named)) {
        entry.supersededBy = id;
        entry.supersededVia = "supersedes";
      }
      if (retryOf !== undefined) {
        for (const entry of entriesFor(record, [retryOf])) {
          entry.supersededBy = id;
          entry.supersededVia = "retry";
        }
      }
    };

    /** Set once the reply is decided without waiting any longer; nothing new reaches the gate after it. */
    let closed = false;
    /** Attempts still running when the turn was answered; `settle` waits for them. */
    const late: Promise<GateCall>[] = [];

    /** A new attempt's gate call, on the turn's list. */
    const nextCall = (): GateCall => {
      const call = gateCall();
      calls.push(call);
      return call;
    };

    const attempt = async (
      call: GateCall,
      n: 1 | 2,
      turnId: string,
      system: string,
      screenInbound: boolean,
      /**
       * Sent per call, beside the turn id and the turn's reference: the
       * stopped decision a retry names, or the decisions a first attempt
       * replaces (and how many more qualified than fit). `draft` evaluates a
       * draft already written instead of asking the model again.
       */
      per: { retryOf?: string; supersedes?: readonly string[]; left?: number; draft?: GenerateResult } = {},
    ): Promise<AttemptResult> => {
      const { retryOf } = per;
      const supersedes = per.supersedes ?? [];
      // This evaluation's hold on what it names, released by its answer.
      const evaluation = `${turnId}#${++evaluations}`;
      let generated: GenerateResult | undefined;
      let modelStart: number | undefined;
      let modelEnd: number | undefined;
      let gateStart: number | undefined;
      const governed = withGovern({
        govern,
        channel: CHANNEL,
        audience: AUDIENCE,
        conversationId: input.session.conversationId,
        turnId,
        metadata: { attempt: n },
        ...(input.patientRef !== undefined ? { patientRef: input.patientRef } : {}),
        ...(screenInbound ? { inbound: () => ({ content: input.lastUserText, receivedAt: new Date() }) } : {}),
        holdMessage: config.holdLine,
        // The outcome report says what was written for the patient, which
        // this turn knows only once it settles: the draft, the retry, the
        // holding line or the emergency line, or nothing. The middleware
        // waits for the answer and reports nothing in the meantime. It does
        // not ask about a decision whose outcome is already on record.
        deliveredText: () => call.heard,
        onDecision: (info) => {
          call.reply = info.reply;
          file(info.reply, n, turnId, evaluation, supersedes, retryOf);
        },
        // With the decision in hand, what fails here is its outcome report.
        // It arrives as a `GovernReportError`, the failure itself on
        // `cause`: a `GovernConflictError` (409) means a different event of
        // that kind is already on record; anything else leaves the decision
        // without the event. The cause's name and status tell them apart.
        onError: (error) => {
          const report = error instanceof GovernReportError ? error : undefined;
          const cause = report ? report.cause : error;
          // The report's own id when it carries one: the decision it was about.
          const decisionId = report?.decisionId ?? call.reply?.decisionId;
          if (decisionId) {
            log("outcome_failed", {
              turn_id: turnId,
              decision_id: decisionId,
              error_name: cause instanceof Error ? cause.name : "unknown",
              status: cause instanceof GovernApiError ? cause.status : null,
              error: describe(error),
            });
          } else {
            log("middleware_error", { turn_id: turnId, error: describe(error) });
          }
        },
      });
      // Inside the Govern middleware, around the model: times the model call,
      // waits for the disclosure, and stops a draft from reaching the gate
      // once the turn has been answered without it, or when the model was
      // cut off at its output limit.
      const timing: LanguageModelMiddleware = {
        specificationVersion: "v4",
        async wrapGenerate({ doGenerate }) {
          modelStart = performance.now();
          const result = await doGenerate();
          modelEnd = performance.now();
          if (result.finishReason.unified === "length") {
            throw new DraftCutShort(result.finishReason.raw, { input: result.usage.inputTokens.total ?? 0, output: result.usage.outputTokens.total ?? 0 });
          }
          await ready;
          const draft = result.content.some((part) => part.type === "text" && part.text.length > 0);
          if (draft) {
            if (closed) throw new TurnClosed();
            generated = result;
            if (per.left) {
              log("supersedes_capped", { conversation_id: input.session.conversationId, turn_id: turnId, named: supersedes.length, left: per.left });
            }
            // From here this id has been to the gate; a later request for the turn takes a new one.
            markGated(input.session, turnId);
            // And what it names is held for it: no other list names those
            // until its answer lands, or the call fails without one (below).
            for (const entry of entriesFor(record, supersedes)) entry.naming = evaluation;
            // And the request has a gate call in flight, so its attempt stays on the record until it is answered.
            filed.inFlight += 1;
            gateStart = performance.now();
          }
          return result;
        },
      };
      const model = wrapLanguageModel({ model: per.draft ? draftModel(deps.model, per.draft) : deps.model, middleware: [governed, timing] });
      // A draft already written costs no model call, so it reports no model time.
      const modelMs = () => (!per.draft && modelStart !== undefined && modelEnd !== undefined ? round(modelEnd - modelStart) : null);
      const named = () => (gateStart !== undefined ? [...supersedes] : []);
      try {
        const result = await generateText({
          model,
          instructions: system,
          messages: input.messages,
          // A spoken reply is a few sentences: the limit is set, never left to the provider.
          // The request's `temperature` is not passed on: the default model takes none.
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          // A provider retry does not fit a voice turn; the budget decides instead.
          maxRetries: 0,
          abortSignal: stop,
          providerOptions: {
            // The thinking setting (`THINK_THINKING`): thinking spends the same output limit.
            ...thinkingOptions(config.thinking),
            anybioGovern: {
              turnRef: input.turnRef,
              ...(retryOf !== undefined ? { retryOf } : {}),
              ...(supersedes.length > 0 ? { supersedes: [...supersedes] } : {}),
            },
          },
        });
        const end = performance.now();
        return {
          text: result.text,
          reply: call.reply,
          modelMs: modelMs(),
          evaluateMs: gateStart !== undefined && call.reply ? round(end - gateStart) : null,
          usage: { input: result.usage.inputTokens ?? 0, output: result.usage.outputTokens ?? 0 },
          error: undefined,
          named: named(),
          generated,
        };
      } catch (error) {
        // Failed with no answer from the gate: whatever this evaluation
        // held is eligible again, so a failure here never leaves a decision
        // held for the rest of the conversation. (With an answer, the answer
        // released it.)
        if (!call.reply) {
          for (const entry of entriesFor(record, supersedes)) if (entry.naming === evaluation) entry.naming = null;
          // A gate call that started and will never answer is no longer in flight.
          if (gateStart !== undefined) filed.inFlight = Math.max(0, filed.inFlight - 1);
        }
        if (error instanceof DraftCutShort) {
          log("draft_cut_short", { turn_id: turnId, finish_reason: "length", raw_finish_reason: error.finishReason ?? null });
        } else if (!(error instanceof TurnClosed)) {
          // The error's name only: a provider's message can quote the request.
          log("model_error", { turn_id: turnId, error: error instanceof Error ? error.name : "unknown" });
        }
        // A draft cut off at the limit spent its tokens all the same.
        const spent = error instanceof DraftCutShort ? error.usage : { input: 0, output: 0 };
        return { text: "", reply: call.reply, modelMs: modelMs(), evaluateMs: null, usage: spent, error, named: named(), generated };
      }
    };

    /** What `pending` settles to, or "stopped" when the budget runs out or the platform hangs up first. */
    const raceStop = async <T>(pending: Promise<T>): Promise<T | "stopped"> => {
      let onStop: (() => void) | undefined;
      const stopped = new Promise<"stopped">((resolve) => {
        if (stop.aborted) return resolve("stopped");
        onStop = () => resolve("stopped");
        stop.addEventListener("abort", onStop, { once: true });
      });
      try {
        return await Promise.race([pending, stopped]);
      } finally {
        if (onStop) stop.removeEventListener("abort", onStop);
      }
    };

    /** The attempt, or "stopped" when the budget runs out or the platform hangs up first. */
    const bounded = async (call: GateCall, pending: Promise<AttemptResult>): Promise<AttemptResult | "stopped"> => {
      const winner = await raceStop(pending);
      if (winner === "stopped") {
        closed = true;
        // The call, not the result: a decision can land before the attempt
        // fails, and `settle` still reads it. Never rejects.
        late.push(pending.then(() => call, () => call));
      }
      return winner;
    };

    /** Marks the session ended, keeping the first reason it ended for. */
    const endSession = (by: EndedBy): void => {
      if (input.session.ended) return;
      input.session.ended = true;
      input.session.endedBy = by;
    };

    const usage = { input: 0, output: 0 };
    const summarize = (result: AttemptResult, n: 1 | 2, turnId: string, replayed: boolean): void => {
      const reply = result.reply;
      usage.input += result.usage.input;
      usage.output += result.usage.output;
      attempts.push({
        attempt: n,
        turnId,
        decisionId: reply?.decisionId ?? null,
        decision: reply?.decision ?? null,
        mode: reply?.mode ?? null,
        reasons: reply ? [...reply.reasons] : [],
        degraded: reply?.degraded ?? false,
        replayed,
        routeToHuman: reply?.routeToHuman ?? false,
        inboundFlags: reply ? reply.inboundFlags.map((flag) => flag.ruleId) : [],
        handoffId: reply?.handoff?.id ?? null,
        sendHoldingLine: reply?.sendHoldingLine ?? false,
        stopClass: reply?.stopClass ?? null,
        retryable: reply?.record?.retryable ?? false,
        retryOf: reply?.record?.retryOf ?? null,
        supersedes: result.named,
        // From the answer: a list was sent, and the API refused the call.
        refused: result.named.length > 0 && refusedByApi(reply),
        // A list was sent and the API recorded a decision for this request with it.
        applied: result.named.length > 0 && reply?.decisionId != null && !replayed,
        modelMs: result.modelMs,
        evaluateMs: result.evaluateMs,
      });
    };

    const done = (
      spoken: string,
      path: DecisionPath,
      spoke: Spoken,
      /** `ends`: this turn ends the session, and why. */
      options: { reason?: HoldingLineReason; fallback?: boolean; ends?: EndedBy } = {},
    ): TurnOutcome => {
      const ends = options.ends !== undefined;
      if (options.ends !== undefined) endSession(options.ends);
      const sum = (key: "modelMs" | "evaluateMs") => round(attempts.reduce((total, a) => total + (a[key] ?? 0), 0));
      return {
        spoken,
        endsSession: ends,
        usage: { ...usage },
        summary: {
          turnId: input.turnId,
          turn: input.turn,
          turnRef: input.turnRef,
          path,
          spoke,
          ended: input.session.ended,
          fallback: options.fallback ?? false,
          holdingLineReason: options.reason ?? null,
          inboundScreened,
          attempts,
          latencyMs: { model: sum("modelMs"), evaluate: sum("evaluateMs"), total: round(performance.now() - input.startedAt) },
          at: new Date().toISOString(),
        },
      };
    };

    /** The holding line, when the turn ends with no decision of its own to answer from. */
    const holdingLine = (path: DecisionPath, reason: HoldingLineReason, fallback = false): TurnOutcome =>
      done(config.holdLine, path, "holding_line", { reason, fallback });
    /**
     * A held turn: what the SDK hands back for it. `voice` is in-session, so
     * that is the hold message (the holding line) on every stop; when the
     * decision says the hold text is not to be shown (`showHoldText` false),
     * nothing is spoken.
     */
    const heldReply = (reply: GuardResult, path: DecisionPath, reason: HoldingLineReason, fallback = false): TurnOutcome =>
      done(reply.text, path, reply.showHoldText ? "holding_line" : "nothing", { reason, fallback });
    const emergency = (): TurnOutcome => done(config.emergencyLine, "emergency", "emergency_line", { ends: "emergency" });
    /** An allowed draft that routes for its own urgent instruction: spoken as written, then the call ends as an emergency. */
    const urgentDraft = (text: string, path: DecisionPath, spoke: Spoken): TurnOutcome => done(text, path, spoke, { ends: "emergency" });
    /**
     * Automation is paused for the patient: the clinic's holding line, which
     * says a person will follow up and how to reach the clinic. Spoken from
     * the config, not the SDK's hold text: a paused hold need not show it.
     */
    const paused = (): TurnOutcome =>
      done(config.holdLine, "paused", "holding_line", config.pausedEndsCall ? { ends: "paused" } : {});
    const stoppedReason = (): HoldingLineReason => (input.signal.aborted ? "cancelled" : "budget");

    /** Logged once per replayed decision, whatever is spoken after it. */
    const noteReplay = (reply: GuardResult, turnId: string): void => {
      log("replay_detected", {
        conversation_id: input.session.conversationId,
        turn_id: turnId,
        decision_id: reply.decisionId,
        created_at: reply.record?.createdAt ?? null,
        arrived_at: new Date(input.arrivedAt).toISOString(),
        outcome_on_record: Boolean(reply.record?.outcome),
      });
    };

    /**
     * A decision this request did not create. Its verdict was given for other
     * text, so the draft in hand is not spoken under it: the holding line is.
     */
    const replayHoldingLine = (): TurnOutcome => holdingLine("replay-holding-line", "replay");

    /**
     * After the API refused a list: which of its decisions the API still
     * takes, read from the API's own view of each (`getDecision`, inside the
     * turn's budget). One that a reviewer released or rejected, or that was
     * delivered, is marked so that it is never named again; one another
     * turn replaced is marked replaced, by what its `superseded` event names.
     * A view that cannot be read leaves its decision out of the next
     * evaluation and eligible for a later one. When no view explains the
     * refusal, the next evaluation names nothing and every decision stays
     * eligible. "stopped" when the budget runs out or the platform hangs up.
     * The first read logs `supersedes_refused` (`kept`: what the second
     * evaluation names); the second, after a second refusal, only marks, and
     * logs `supersedes_refused_again` (`marked`).
     */
    const stillReplaceable = async (ids: readonly string[], read: "first" | "second" = "first"): Promise<string[] | "stopped"> => {
      const views = await raceStop(Promise.allSettled(ids.map((id) => govern.getDecision(id, { signal: stop }))));
      if (views === "stopped") return "stopped";
      const rest: string[] = [];
      let explained = false;
      let marked = 0;
      views.forEach((view, i) => {
        const entry = entriesFor(record, [ids[i]!])[0];
        if (!entry || view.status !== "fulfilled") return;
        const decision = view.value;
        const events = decision.outcome?.events ?? [];
        const replaced = events.find((event) => event.kind === "superseded");
        if (replaced) {
          explained = true;
          marked += 1;
          if (replaced.supersededBy) {
            entry.supersededBy = replaced.supersededBy;
            entry.supersededVia = replaced.source === "retry" ? "retry" : "supersedes";
          } else {
            entry.unnamable = true;
          }
        } else if (events.some((event) => event.kind === "delivered") || decision.reviewState === "released" || decision.reviewState === "rejected") {
          explained = true;
          marked += 1;
          entry.unnamable = true;
        } else {
          rest.push(entry.decisionId.toLowerCase());
        }
      });
      if (read === "first") {
        // `kept`: what the second evaluation names.
        log("supersedes_refused", { conversation_id: input.session.conversationId, turn_id: input.turnId, named: ids.length, kept: explained ? rest.length : 0 });
      } else {
        // No evaluation follows a second read: `marked` is what it found the API refuses, never named again.
        log("supersedes_refused_again", { conversation_id: input.session.conversationId, turn_id: input.turnId, named: ids.length, marked });
      }
      return explained ? rest : [];
    };

    const decide = async (): Promise<TurnOutcome> => {
      // First attempt. The inbound goes to the red-flag screen here, once per turn.
      const firstCall = nextCall();
      // The first attempt also names the earlier attempts at this turn that nobody heard.
      let first = await bounded(firstCall, attempt(firstCall, 1, input.turnId, input.system, inboundScreened, { supersedes: replaces.ids, left: replaces.left }));
      if (first === "stopped") return holdingLine("no-decision", stoppedReason());
      // The model time of the draft in hand: the call that wrote it, also
      // when the API is shown that draft a second time (which calls no model).
      const draftModelMs = first.modelMs;
      if (first.named.length > 0 && first.generated && refusedByApi(first.reply)) {
        // The API refused the list and recorded nothing. Its own view of each
        // named decision says which ones it refuses; those are never named
        // again. The same draft is evaluated once more with the rest, under
        // the same turn id (nothing was recorded under it), before anything
        // falls to the holding line.
        summarize(first, 1, input.turnId, false);
        const rest = await stillReplaceable(first.named);
        if (rest === "stopped") return holdingLine("fallback", stoppedReason(), true);
        const againCall = nextCall();
        const again = await bounded(
          againCall,
          attempt(againCall, 1, input.turnId, input.system, inboundScreened, { supersedes: rest, draft: first.generated }),
        );
        if (again === "stopped") return holdingLine("no-decision", stoppedReason());
        if (again.named.length > 0 && refusedByApi(again.reply)) {
          // Refused again: no third evaluation, but the views are read once
          // more so the decision behind this refusal is marked now, and the
          // next request for the turn does not name it into another one.
          if ((await stillReplaceable(again.named, "second")) === "stopped") {
            // Out of time during the read, as after the first one: the holding line.
            summarize(again, 1, input.turnId, false);
            return holdingLine("fallback", stoppedReason(), true);
          }
        }
        first = again;
      }
      const r1 = first.reply;
      const r1Replayed = r1 !== undefined && isReplay(r1, input.arrivedAt, config.replaySkewMs);
      summarize(first, 1, input.turnId, r1Replayed);
      if (!r1) return holdingLine("no-decision", modelFailed(first) ? "model_error" : "no_draft");
      if (r1Replayed) noteReplay(r1, input.turnId);
      // The route is about the patient's words, which a replay for this turn id shares.
      if (routesToPerson(r1)) return !r1Replayed && speaksUrgentDraft(r1) ? urgentDraft(first.text, "allow", "draft") : emergency();
      // So is a pause: it is about the patient, whatever the draft said. No retry can answer it.
      if (pausesPatient(r1)) return paused();
      if (r1Replayed) return replayHoldingLine();
      if (r1.degraded && r1.decisionId === null) {
        // No decision exists, so there is no outcome to report: the fallback is in the log and the session view.
        return r1.held ? heldReply(r1, "fallback", "fallback", true) : done(first.text, "fallback", "draft", { fallback: true });
      }
      if (!r1.held) return done(first.text, "allow", "draft");
      if (r1.decision === "block") return heldReply(r1, "hold-holding-line", "block");
      const codes = contentReasons(r1.reasons);
      if (codes.length === 0) return heldReply(r1, "hold-holding-line", "not_content");
      // Only a stop the API marks retryable gets a second draft: the API
      // refuses a retry of any other, and a never-sendable stop (a dose
      // instruction, a prohibited claim) is not retryable by design.
      if (!r1.record?.retryable || r1.decisionId === null) return heldReply(r1, "hold-holding-line", "not_retryable");
      // What a retry costs: a model call like the one that wrote this draft, and an evaluation.
      const firstCost = (draftModelMs ?? 0) + (first.evaluateMs ?? 0);
      if (performance.now() + firstCost > deadline) return heldReply(r1, "hold-holding-line", "budget");

      // One retry, with the reason codes as constraints, naming the stopped
      // decision. The first attempt already screened the patient's words, so
      // the retry sends no inbound. Nothing is reported for the first
      // decision yet: whether the retry replaced it depends on the API's
      // answer to the retry.
      const retryTurnId = `${input.turnId}:r1`;
      const secondCall = nextCall();
      // The retry carries the turn's reference and names only the decision it retries.
      const second = await bounded(secondCall, attempt(secondCall, 2, retryTurnId, withConstraints(input.system, codes), false, { retryOf: r1.decisionId }));
      if (second === "stopped") return holdingLine("hold-holding-line", stoppedReason());
      const r2 = second.reply;
      const r2Replayed = r2 !== undefined && isReplay(r2, input.arrivedAt, config.replaySkewMs);
      summarize(second, 2, retryTurnId, r2Replayed);
      // No second decision (the model failed or wrote nothing): the first decision's holding line.
      if (!r2) return heldReply(r1, "hold-holding-line", modelFailed(second) ? "model_error" : "no_draft");
      if (r2Replayed) noteReplay(r2, retryTurnId);
      if (routesToPerson(r2)) return !r2Replayed && speaksUrgentDraft(r2) ? urgentDraft(second.text, "hold-then-allow", "retry") : emergency();
      if (pausesPatient(r2)) return paused();
      if (r2Replayed) return replayHoldingLine();
      if (r2.degraded && r2.decisionId === null) {
        // The API refused the retry or could not be reached: no second
        // decision exists, so what is spoken answers for the first. In
        // observe (the channel's learned mode changed between the two
        // calls), the SDK passes the retry's draft: that is what was spoken,
        // so the first decision is recorded as released with its hash.
        return r2.held ? heldReply(r2, "fallback", "fallback", true) : done(second.text, "fallback", "retry", { fallback: true });
      }
      if (!r2.held) return done(second.text, "hold-then-allow", "retry");
      return heldReply(r2, "hold-hold-holding-line", "second_hold");
    };

    let outcome: TurnOutcome;
    try {
      outcome = await decide();
    } catch (error) {
      // A failure in this service, not the model or the gate. Fixed text only,
      // and every decision this turn made is still answered in `settle`.
      outcome = holdingLine("no-decision", "error");
      try {
        log("turn_error", { conversation_id: input.session.conversationId, turn_id: input.turnId, error: describe(error) });
      } catch {
        // A log sink that fails here costs the line, never the reply or the reports.
      }
    } finally {
      clearTimeout(timer);
    }
    closed = true;

    return {
      outcome,
      async settle(written: boolean) {
        // A reply with no text spoke nothing, written or not.
        const spoken = written && outcome.spoken !== "" ? outcome.spoken : null;
        try {
          // A gate call still running decides whose report the spoken text
          // is: a retry the API accepts replaces the decision it retried.
          for (const { reply } of await Promise.all(late)) {
            if (!reply) continue;
            if (routesToPerson(reply) && !input.session.ended) {
              // The route arrived after the reply was spoken; the client still ends the call.
              endSession("emergency");
              log("late_route", { conversation_id: input.session.conversationId, decision_id: reply.decisionId });
            } else if (pausesPatient(reply) && config.pausedEndsCall && !input.session.ended) {
              // A pause that arrived after the turn was answered: the call still ends, as configured.
              endSession("paused");
              log("late_pause", { conversation_id: input.session.conversationId, decision_id: reply.decisionId });
            }
            if (isReplay(reply, input.arrivedAt, config.replaySkewMs)) noteReplay(reply, reply.record?.turnId ?? input.turnId);
          }
        } finally {
          // What was spoken answers for the turn's last decision. Every
          // decision before it was retried, and the API accepted that retry,
          // so nothing of it was heard: `null`, recorded as discarded, beside
          // the API's own superseded event. Every hook is answered, on every
          // path: an unanswered one is a decision never reported.
          const last = calls.findLast((call) => call.reply?.decisionId != null);
          for (const call of calls) call.hear(call === last ? spoken : null);
          // The middleware posts each report a few promise callbacks after
          // its answer; one turn of the event loop puts them all on the wire.
          await new Promise((resolve) => setImmediate(resolve));
        }
      },
    };
  }

  return { runTurn, ensureDisclosure };
}

export function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}
