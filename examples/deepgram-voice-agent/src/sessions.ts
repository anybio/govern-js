// Per-conversation state, in memory. One process, bounded. A conversation
// with work in flight (a request, a gate call still running after its turn
// was answered, or an outcome report not yet sent) is never dropped, and
// neither is one that ended within the longest a call can last, or whose
// call closed within the last minute. Past the bound, conversations idle
// longer than a call can last go first; at twice the bound, the quiet
// conversation idle longest that is live, or closed over a minute ago,
// goes; when nothing can go, a new conversation is refused. A deployment
// that runs more than one process, or restarts mid-call, keeps this in a
// shared store.
//
// The record of decisions by patient turn lives here too: which decisions
// each attempt at a turn made, and what replaced each. A new attempt at a
// turn names the earlier attempts nobody heard in `supersedes`
// (`supersedesFor`).

import { randomBytes } from "node:crypto";

import { MAX_SUPERSEDES } from "@anybio/govern";

import { endReasonFor, type CloseReport, type EndReason } from "./close";
import type { TurnOutcome, TurnSummary } from "./think";

/** Turn results kept per conversation, so a repeated request replays the same reply. */
const MAX_TURN_RESULTS = 64;
/** Turn ids remembered per conversation as having been to the gate. */
const MAX_GATED_IDS = 512;
/** Patient turns whose decisions are kept per conversation, for `supersedes` and the session view. */
const MAX_TURN_RECORDS = 64;
/**
 * Requests kept per patient turn. The platform re-sends a turn a few times
 * at most. A bound on settled attempts only: one with a gate call still in
 * flight, or with a decision another evaluation is naming, is never dropped
 * (see `startAttempt`).
 */
export const MAX_ATTEMPTS_PER_TURN = 32;
/** A Deepgram agent session lasts at most two hours; a conversation idle longer is over. */
export const CALL_MAX_MS = 2 * 60 * 60 * 1000 + 5 * 60 * 1000;
/**
 * How long a conversation whose call closed is kept from the store's second
 * tier once its end has settled: the platform's late requests for a call
 * that closed land within seconds. Past it, the store may drop the
 * conversation as it drops a quiet live one. A conversation that ended
 * (an emergency, a pause) keeps the whole `CALL_MAX_MS`.
 */
export const CLOSED_GRACE_MS = 60 * 1000;

export interface Session {
  conversationId: string;
  createdAt: string;
  /** The key for this conversation's turn-id hashes. Random, in memory only. */
  salt: Buffer;
  /** The session has ended: the client ends the call. */
  ended: boolean;
  /**
   * Why it ended: `emergency` when the decision routed the patient to a
   * person (a red flag on the message, or the draft's own urgent
   * instruction), `paused` when a hold sat on a hand-off that pauses
   * automation for the patient. Null while it has not. A later request hears
   * the emergency line or the holding line, by which it was.
   */
  endedBy: EndedBy | null;
  /** A turn took the paused path, whether or not it ended the session. */
  paused: boolean;
  /** How the client says the agent session closed; null until it says so. The first report decides. */
  closed: CloseReport | null;
  /** The end this service records for the conversation, once the client reported the close. Never a second one. */
  end: SessionEnd | null;
  /** Turns this service computed (a replayed request is not a new turn). */
  turns: number;
  lastDecision: TurnSummary | null;
  /** The disclosure is on record for this conversation. */
  disclosed: boolean;
  /** The disclosure write in flight, shared by concurrent first requests. */
  disclosing: Promise<boolean> | null;
  /** Requests for one conversation run one at a time, in arrival order. */
  queue: Promise<void>;
  /** Requests accepted and not yet answered. */
  inFlight: number;
  /** Turns still settling: a gate call still running, or outcome reports not yet sent. */
  settling: number;
  /** The settling of each turn not yet done: the conversation's end waits for every one. */
  turnWork: Set<Promise<void>>;
  /** `Date.now()` of the last request. */
  lastActivity: number;
  /** Turn results by the turn's base id, oldest first: replies that were written. */
  results: Map<string, TurnOutcome>;
  /** Turn ids that have been to the gate. A second request for one of them takes a new id. */
  gated: Map<string, true>;
  /** The decisions this service made, by patient turn (`turnRef`), oldest turn first. */
  record: Map<string, TurnRecord>;
}

/** Why a session ended: the patient was routed to a person, or automation is paused for the patient. */
export type EndedBy = "emergency" | "paused";

/**
 * Where the end of the conversation stands: `sending` while the call is on
 * its way; `recorded` when the API recorded it (201); `already_recorded`
 * when the API had the same reason on record (200); `conflict` when it had
 * another reason (409); `not_evaluated` when the API has no turn of the
 * conversation (404, `code: conversation_not_found`); `unsupported` when the
 * server has no end route (a 404 with no code, and a kind that is the API's
 * not-found or none: `GovernApiError`, `code` null); `failed` for any other
 * failure. The service makes one call, whatever its answer.
 */
export type EndStatus = "sending" | "recorded" | "already_recorded" | "conflict" | "not_evaluated" | "unsupported" | "failed";

export interface SessionEnd {
  /** Read again once the requests ahead of the end are answered: one of them can end the session as an emergency or a pause. */
  reason: EndReason;
  status: EndStatus;
  /** Settles (never rejects) once the API has answered. */
  done: Promise<void>;
  /** `Date.now()` when `done` settled; null before. The store keeps the conversation for `CLOSED_GRACE_MS` after it. */
  doneAt: number | null;
}

/** How a decision was replaced, in the words of the API's `superseded` event: by its retry, or by a later attempt's `supersedes`. */
export type SupersededVia = "retry" | "supersedes";

/**
 * One decision this service made, filed under its patient turn when the API
 * answered. Ids and codes; never text. A decision still being decided is
 * never on the record: it is filed only once it has landed.
 */
export interface DecisionEntry {
  decisionId: string;
  /** 1 for the request's first draft, 2 for its retry. */
  attempt: 1 | 2;
  turnId: string;
  decision: string;
  mode: string;
  /** The draft was waiting for review when it was decided: an item in the review queue until something replaces it. */
  inReview: boolean;
  /** The decision that replaced this one, as the API recorded it; null while nothing has. */
  supersededBy: string | null;
  supersededVia: SupersededVia | null;
  /**
   * The turn id of an evaluation that names this decision and has not been
   * answered yet. No other list names it meanwhile; the answer clears it,
   * whatever it was (a list the API could not be reached with leaves the
   * decision as eligible as before).
   */
  naming: string | null;
  /** The API's own view showed it cannot be replaced (a reviewer acted on it, or it was delivered): never named. */
  unnamable: boolean;
}

/** One request's attempt at a patient turn: the decisions it made, as they landed. */
export interface TurnAttempt {
  /** The request's turn id: the base id, or the base with `:a<k>`. */
  turnId: string;
  /** How many patient lines the request's history carried before its last one. */
  earlierLines: number;
  /** The patient reference the request carried. The API supersedes only within one patient reference. */
  patientRef: string | undefined;
  decisions: DecisionEntry[];
  /** Gate calls of this request that have started and not been answered: their decisions are still to be filed here. */
  inFlight: number;
}

/** Every request this service decided for one patient turn, oldest first. */
export interface TurnRecord {
  turn: number;
  turnRef: string;
  attempts: TurnAttempt[];
}

/** Every conversation in the store has work in flight, or ended within its window, or closed within its grace. */
export class StoreFull extends Error {}

export class SessionStore {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly max: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(conversationId: string): Session | undefined {
    return this.sessions.get(conversationId);
  }

  /** The conversation's state, created on first use. Touching it makes it the most recent. Throws `StoreFull` when there is no room. */
  open(conversationId: string): { session: Session; created: boolean } {
    const existing = this.sessions.get(conversationId);
    if (existing) {
      existing.lastActivity = this.now();
      this.sessions.delete(conversationId);
      this.sessions.set(conversationId, existing);
      return { session: existing, created: false };
    }
    if (!this.makeRoom()) throw new StoreFull("no room for another conversation");
    const session: Session = {
      conversationId,
      createdAt: new Date(this.now()).toISOString(),
      salt: randomBytes(16),
      ended: false,
      endedBy: null,
      paused: false,
      closed: null,
      end: null,
      turns: 0,
      lastDecision: null,
      disclosed: false,
      disclosing: null,
      queue: Promise.resolve(),
      inFlight: 0,
      settling: 0,
      turnWork: new Set(),
      lastActivity: this.now(),
      results: new Map(),
      gated: new Map(),
      record: new Map(),
    };
    this.sessions.set(conversationId, session);
    return { session, created: true };
  }

  get size(): number {
    return this.sessions.size;
  }

  /** Room for one more conversation. False when nothing may be dropped. */
  private makeRoom(): boolean {
    const quiet = (session: Session) => session.inFlight === 0 && session.settling === 0;
    const over = (session: Session) => this.now() - session.lastActivity > CALL_MAX_MS;
    // Conversations idle longer than any call can last, oldest first.
    while (this.sessions.size >= this.max) {
      const victim = this.first((session) => quiet(session) && over(session));
      if (victim === undefined) break;
      this.sessions.delete(victim);
    }
    // The bound is soft for live calls, up to twice its size.
    if (this.sessions.size < this.max * 2) return true;
    // Then the quiet conversation idle longest that is live, or whose call
    // closed more than its grace ago; never one that ended within its
    // window, or closed within its grace: its next request must still find
    // it ended, or closed, and never reach the gate.
    const graceOver = (end: SessionEnd) => end.doneAt !== null && this.now() - end.doneAt > CLOSED_GRACE_MS;
    const victim = this.first((session) => quiet(session) && !session.ended && (session.end === null || graceOver(session.end)));
    if (victim === undefined) return false;
    this.sessions.delete(victim);
    return true;
  }

  /** The least recently active conversation that passes `test`. */
  private first(test: (session: Session) => boolean): string | undefined {
    for (const [id, session] of this.sessions) if (test(session)) return id;
    return undefined;
  }
}

/** How long a close that landed before any request of its conversation is kept. */
export const EARLY_CLOSE_MS = 60_000;
/** Closes kept at most, oldest dropped first: a bound on memory, far above what a minute of calls produces. */
export const MAX_EARLY_CLOSES = 1024;

/**
 * A close kept from before its conversation had a session: the report,
 * whether a request was arriving when it landed, the reason those read with
 * nothing else known, and when it landed.
 */
export interface EarlyClose {
  report: CloseReport;
  requestPending: boolean;
  reason: EndReason;
  at: Date;
}

/**
 * Closes that found no conversation to end: the platform's request for the
 * patient's first turn is server to server, and on a hang-up it can land
 * after the client's close. Such a request, or a later close that finds it
 * arriving, finds the close here (`take`) for `EARLY_CLOSE_MS`, so the
 * request is answered as one after the close and never decided, and the
 * end goes out with the close's facts. The first close for a conversation
 * decides, as on a conversation the service knows. Expired entries go as
 * the set is used; no timer runs.
 */
export class EarlyCloses {
  private readonly closes = new Map<string, EarlyClose & { expires: number }>();

  /** Closes kept. */
  get size(): number {
    return this.closes.size;
  }

  /** Keeps the close, unless one for the conversation is already kept; answers the one kept. */
  remember(conversationId: string, report: CloseReport, requestPending: boolean, now: number): EarlyClose {
    this.prune(now);
    const kept = this.closes.get(conversationId);
    if (kept) return kept;
    const reason = endReasonFor({ endedBy: null, paused: false, requestPending, report });
    const close = { report, requestPending, reason, at: new Date(now), expires: now + EARLY_CLOSE_MS };
    this.closes.set(conversationId, close);
    while (this.closes.size > MAX_EARLY_CLOSES) {
      const oldest = this.closes.keys().next();
      if (oldest.done) break;
      this.closes.delete(oldest.value);
    }
    return close;
  }

  /** The close kept for the conversation, once: it is forgotten as it is taken. */
  take(conversationId: string, now: number): EarlyClose | undefined {
    this.prune(now);
    const kept = this.closes.get(conversationId);
    this.closes.delete(conversationId);
    return kept;
  }

  /** Entries are kept in arrival order with one lifetime, so the expired ones are at the front. */
  private prune(now: number): void {
    for (const [conversationId, close] of this.closes) {
      if (close.expires > now) break;
      this.closes.delete(conversationId);
    }
  }
}

export function rememberResult(session: Session, baseTurnId: string, outcome: TurnOutcome): void {
  session.results.set(baseTurnId, outcome);
  while (session.results.size > MAX_TURN_RESULTS) {
    const oldest = session.results.keys().next();
    if (oldest.done) break;
    session.results.delete(oldest.value);
  }
}

export function markGated(session: Session, turnId: string): void {
  session.gated.set(turnId, true);
  while (session.gated.size > MAX_GATED_IDS) {
    const oldest = session.gated.keys().next();
    if (oldest.done) break;
    session.gated.delete(oldest.value);
  }
}

/**
 * The id a new attempt at this turn uses: the base id, or, when an earlier
 * request already took the base id to the gate without a reply being
 * written, the base with the first free `:a<k>` suffix. The API answers a
 * repeated id with its stored decision, which was given for other text.
 */
export function freshTurnId(session: Session, baseTurnId: string): string {
  if (!session.gated.has(baseTurnId)) return baseTurnId;
  let k = 2;
  while (session.gated.has(`${baseTurnId}:a${k}`)) k += 1;
  return `${baseTurnId}:a${k}`;
}

/** The record of one patient turn, created on first use. Past the bound, the oldest turn's record goes. */
export function turnRecord(session: Session, turn: number, turnRef: string): TurnRecord {
  const existing = session.record.get(turnRef);
  if (existing) return existing;
  const created: TurnRecord = { turn, turnRef, attempts: [] };
  session.record.set(turnRef, created);
  while (session.record.size > MAX_TURN_RECORDS) {
    const oldest = session.record.keys().next();
    if (oldest.done) break;
    session.record.delete(oldest.value);
  }
  return created;
}

/**
 * An attempt nothing more will be filed on or marked through: no gate call
 * of its own still in flight, and no decision of it held by an evaluation
 * that has not been answered. A request that failed with nothing to name is
 * settled too.
 */
function settled(attempt: TurnAttempt): boolean {
  return attempt.inFlight === 0 && attempt.decisions.every((entry) => entry.naming === null);
}

/**
 * A new request's attempt at the turn, on the turn's record. Past the bound,
 * the oldest settled attempt goes, as many as it takes. An attempt still in
 * flight is never dropped: its decision would land on an attempt no list
 * reads, and be neither named nor marked. When every older attempt is in
 * flight the record grows past the bound, and `onOverCap` is told the counts.
 */
export function startAttempt(
  record: TurnRecord,
  attempt: Omit<TurnAttempt, "decisions" | "inFlight">,
  onOverCap?: (counts: { attempts: number; inFlight: number }) => void,
): TurnAttempt {
  const created: TurnAttempt = { ...attempt, decisions: [], inFlight: 0 };
  record.attempts.push(created);
  while (record.attempts.length > MAX_ATTEMPTS_PER_TURN) {
    const oldest = record.attempts.findIndex((candidate) => candidate !== created && settled(candidate));
    if (oldest === -1) {
      onOverCap?.({ attempts: record.attempts.length, inFlight: record.attempts.filter((candidate) => !settled(candidate)).length });
      break;
    }
    record.attempts.splice(oldest, 1);
  }
  return created;
}

export interface SupersedesChoice {
  /** At most `MAX_SUPERSEDES` (8, the API's cap) decision ids, in ascending order, as the API lists them. */
  ids: string[];
  /** Decisions that qualified and did not fit; a later attempt at the turn can name them. */
  left: number;
}

/**
 * The decisions a new attempt at this turn replaces: the earlier attempts at
 * the same patient turn that nobody heard. A request for turn N means the
 * platform's history carries no reply to turn N, so whatever this service
 * wrote for an earlier attempt at N was dropped. A reply that was spoken
 * moves the history on to turn N+1, so it is never on this list.
 *
 * A decision is named when it:
 * - is on the record: it landed (a decision still being decided is not
 *   there yet, which is what keeps the API's 409 for one from arising) and
 *   this service created it (a replayed decision is not filed);
 * - has not been replaced: not retried, not named by another attempt the
 *   API accepted, and not named by an evaluation still waiting for its
 *   answer;
 * - was not found, after a list the API refused, to be one the API refuses
 *   (acted on by a reviewer, or delivered);
 * - was recorded for this request's patient reference. This mirrors the
 *   API's 400; on a live call the patient reference is fixed in the
 *   settings for the session, so it is not expected to leave anything out;
 * - belongs to a request whose history carried as many patient lines before
 *   its last one as this request's does. A re-send of the turn replaces the
 *   patient's last line with a longer one and keeps the count. A history
 *   with more lines than that has kept the earlier request's exchange and
 *   moved on: the turn number repeats only because the history did not grow
 *   by one reply per spoken turn (a greeting missing from a later request,
 *   or a reply that wrote nothing), and that attempt was answered, so it is
 *   left alone. The count, not the words: a short line ("yes") said again
 *   at a later turn is not taken for the earlier one.
 *
 * Both tests are positional, so they assume the platform never trims the
 * history from the front. If it did, a later genuine turn could arrive with
 * the turn number and the count of an earlier one, and the reply heard
 * there would be named. The API would accept that: in enforce, of its
 * refusals, the one that could apply to a heard reply is a `delivered`
 * event, and this service reports `released`, never `delivered`. (In
 * observe a held draft is spoken too, and a reviewer can still act on it,
 * which the API refuses; that and the others are honoured by reading the
 * API's view after a refused list.)
 *
 * Over the cap, the decisions held for review go first (each is an item in
 * the review queue), then the oldest. The ids chosen go out in ascending order.
 */
export function supersedesFor(record: TurnRecord, request: { patientRef: string | undefined; earlierLines: number }): SupersedesChoice {
  const eligible: DecisionEntry[] = [];
  for (const attempt of record.attempts) {
    if (attempt.patientRef !== request.patientRef) continue;
    if (attempt.earlierLines !== request.earlierLines) continue;
    for (const entry of attempt.decisions) {
      if (entry.supersededBy !== null || entry.naming !== null || entry.unnamable) continue;
      eligible.push(entry);
    }
  }
  const ranked = [...eligible.filter((entry) => entry.inReview), ...eligible.filter((entry) => !entry.inReview)];
  const ids = ranked
    .slice(0, MAX_SUPERSEDES)
    .map((entry) => entry.decisionId.toLowerCase())
    .sort();
  return { ids, left: ranked.length - ids.length };
}

/** The entries of this turn's record for these decision ids. */
export function entriesFor(record: TurnRecord, ids: readonly string[]): DecisionEntry[] {
  const wanted = new Set(ids.map((id) => id.toLowerCase()));
  return record.attempts.flatMap((attempt) => attempt.decisions).filter((entry) => wanted.has(entry.decisionId.toLowerCase()));
}

/** One decision as `GET /sessions/:id` shows it: ids and codes. */
export interface DecisionView {
  turn: number;
  turnRef: string;
  turnId: string;
  attempt: 1 | 2;
  decisionId: string;
  decision: string;
  mode: string;
  /** The decision that replaced this one, and how; null while nothing has. */
  supersededBy: string | null;
  supersededVia: SupersededVia | null;
}

/**
 * The end as `GET /sessions/:id` and `POST /sessions/:id/close` show it: the
 * reason once the API has it on record (`recorded` or `already_recorded`),
 * else null; and where the call stands, null until the client reported the
 * close.
 */
export function endView(session: Session): { endReason: EndReason | null; endStatus: EndStatus | null } {
  const end = session.end;
  const onRecord = end !== null && (end.status === "recorded" || end.status === "already_recorded");
  return { endReason: onRecord ? end.reason : null, endStatus: end?.status ?? null };
}

/**
 * What `GET /sessions/:id` returns. Ids, codes and timings; never text.
 * `decisions` is every decision this service made in the conversation, by
 * patient turn, oldest first, with what replaced each. `endReason` is the
 * reason the conversation's end was recorded with, once the API has it.
 */
export function sessionView(session: Session) {
  const decisions: DecisionView[] = [];
  for (const record of session.record.values()) {
    for (const attempt of record.attempts) {
      for (const entry of attempt.decisions) {
        decisions.push({
          turn: record.turn,
          turnRef: record.turnRef,
          turnId: entry.turnId,
          attempt: entry.attempt,
          decisionId: entry.decisionId,
          decision: entry.decision,
          mode: entry.mode,
          supersededBy: entry.supersededBy,
          supersededVia: entry.supersededVia,
        });
      }
    }
  }
  return {
    conversationId: session.conversationId,
    ended: session.ended,
    endedBy: session.endedBy,
    turns: session.turns,
    lastDecision: session.lastDecision,
    decisions,
    ...endView(session),
  };
}
