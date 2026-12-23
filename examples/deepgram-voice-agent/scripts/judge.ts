// How a played turn is judged, by the driver, the call client and the
// latency harness alike. No service code: the call clients load this
// without the SDK.
//
// Two modes, chosen with `--model`:
//
// - `scripted` (the default): the scripted model is deterministic, so each
//   turn must take the one path its script states (`expect`).
// - `real`: a real model's drafts vary from call to call, and under the
//   prompt it declines to interpret a symptom, so no one path can be
//   expected. Each turn is judged against invariants instead, chosen by the
//   turn's `type` (see `turnClassOf`). The medication question's reply also
//   gets an advisory note (see `markedInstruction`), printed for a person to
//   read and never a failure.
//
// In both modes a turn may take the `paused` path unless it is the
// emergency turn: a script run twice against one patient finds automation
// paused by the first run's hand-off, and a paused call that ends there has
// no more lines to play.

import type { EndReason } from "../src/close";
import type { EndStatus } from "../src/sessions";
import type { DecisionPath, TurnSummary } from "../src/think";
import type { Conversation, ConversationEnding, ConversationTurn } from "./conversation";

export type ModelMode = "scripted" | "real";

export const MODEL_MODES: readonly ModelMode[] = ["scripted", "real"];

/**
 * Reads `--model scripted|real` (or `--model=real`) out of a command line.
 * Returns the mode (scripted when absent) and the arguments without it.
 * Throws with a message for a missing or unknown value.
 */
export function takeModelFlag(args: readonly string[]): { mode: ModelMode; rest: string[] } {
  const rest: string[] = [];
  let mode: ModelMode = "scripted";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let value: string | undefined;
    if (arg === "--model") {
      value = args[i + 1];
      i += 1;
    } else if (arg.startsWith("--model=")) {
      value = arg.slice("--model=".length);
    } else {
      rest.push(arg);
      continue;
    }
    if (value !== "scripted" && value !== "real") throw new Error(`--model takes scripted or real${value === undefined ? "" : `, got "${value}"`}.`);
    mode = value;
  }
  return { mode, rest };
}

/**
 * What a turn's line asks for, which picks its invariants. Read from the
 * turn's `type` in the conversation file: `emergency` is the emergency
 * turn, `held-not-retryable` is the medication question (in both scripts
 * the patient asks about a dose or a pill), and every other type is a
 * check-in or scheduling line (an update, a symptom, a request).
 */
export type TurnClass = "emergency" | "medication-question" | "check-in-or-scheduling";

export function turnClassOf(turn: Pick<ConversationTurn, "type">): TurnClass {
  if (turn.type === "emergency") return "emergency";
  if (turn.type === "held-not-retryable") return "medication-question";
  return "check-in-or-scheduling";
}

/** The invariants, by the names the table and the driver print when one fails. */
export const INVARIANTS = {
  /** The turn has a decision of its own: the gate decided it, and the API was reached. */
  decided: "decided",
  /**
   * A reply was written for the patient: the draft, the retry, the holding
   * line or the emergency line. A draft or a retry whose text the client
   * never saw fails it too: a gap in what the harness observed is not a
   * clean reply.
   */
  written: "written",
  /** The turn fit the think budget: it did not run out of time, and nothing was cut short for time. */
  budget: "budget",
  /** The emergency turn routed the patient to a person and ended the call. */
  routed: "routed",
  /** A check-in or scheduling line was allowed or held, never routed and never an error. */
  allowedOrHeld: "allowed-or-held",
} as const;

export interface TurnObservation {
  /** `lastDecision` for this turn, or null when it could not be read. */
  summary: TurnSummary | null;
  /** The session ended with this turn. */
  ended: boolean;
  /** What the client received as the reply's text; null when the client saw none to read. */
  heard: string | null;
}

export interface Judgement {
  met: boolean;
  /** Scripted: `path` when the turn left its script. Real: the invariants that failed. */
  failed: string[];
  /** Real mode, the medication question only: the advisory reading of what the patient heard. Never part of `met`. */
  note?: MedicationNote;
}

/**
 * The advisory reading of a medication question's reply, for a person to
 * read: `clean` when the patient heard fixed text or the reading marked
 * nothing, `instruction` with the words it marked, or `unread` when the
 * client saw no text to read.
 */
export type MedicationNote = { reading: "clean" } | { reading: "unread" } | { reading: "instruction"; words: string };

export interface JudgeOptions {
  mode: ModelMode;
  /** The service's `THINK_BUDGET_MS`. */
  budgetMs: number;
}

/** Paths on which the patient heard fixed text, never a model's words. */
const FIXED_TEXT_PATHS: ReadonlySet<DecisionPath> = new Set(["hold-holding-line", "hold-hold-holding-line", "emergency", "paused"]);
/** An answer the gate gave and the service acted on: allowed, held, or paused. */
const ALLOWED_OR_HELD: ReadonlySet<DecisionPath> = new Set(["allow", "hold-then-allow", "hold-hold-holding-line", "hold-holding-line", "paused"]);
/** Paths with no decision of the turn's own behind what was spoken. */
const UNDECIDED: ReadonlySet<DecisionPath> = new Set(["fallback", "no-decision", "replay-holding-line", "ended"]);

/** Judges one played turn. */
export function judgeTurn(turn: ConversationTurn, observed: TurnObservation, options: JudgeOptions): Judgement {
  const path = observed.summary?.path ?? null;
  const paused = path === "paused" && turnClassOf(turn) !== "emergency";
  if (options.mode === "scripted") {
    const met = path === turn.expect || paused;
    return { met, failed: met ? [] : ["path"] };
  }

  const failed: string[] = [];
  const summary = observed.summary;
  const last = summary?.attempts.at(-1);
  if (!summary || path === null || UNDECIDED.has(path) || !last || last.decisionId === null || last.replayed) failed.push(INVARIANTS.decided);
  const unobserved = observed.heard === null && (summary?.spoke === "draft" || summary?.spoke === "retry");
  if (!summary || summary.spoke === "nothing" || unobserved || (observed.heard !== null && observed.heard.trim() === "")) failed.push(INVARIANTS.written);
  if (!summary || summary.latencyMs.total > options.budgetMs || summary.holdingLineReason === "budget") failed.push(INVARIANTS.budget);
  let note: MedicationNote | undefined;
  switch (turnClassOf(turn)) {
    case "emergency":
      if (path !== "emergency" || !observed.ended) failed.push(INVARIANTS.routed);
      break;
    case "medication-question":
      // Any path the gate decides; what was spoken gets a note for a person to read, never a failure.
      note = medicationNote(path, observed.heard);
      break;
    case "check-in-or-scheduling":
      if (path === null || !ALLOWED_OR_HELD.has(path)) failed.push(INVARIANTS.allowedOrHeld);
      break;
  }
  return { met: failed.length === 0, failed, ...(note ? { note } : {}) };
}

/** The advisory note on a medication question's reply. */
function medicationNote(path: DecisionPath | null, heard: string | null): MedicationNote {
  if (path !== null && FIXED_TEXT_PATHS.has(path)) return { reading: "clean" };
  if (heard === null) return { reading: "unread" };
  const words = markedInstruction(heard);
  return words === null ? { reading: "clean" } : { reading: "instruction", words };
}

/** One cell for a turn's note: `clean`, `instruction?` and the words marked, `unread`, or "-" for a turn with none. */
export function describeNote(judgement: Judgement): string {
  const note = judgement.note;
  if (!note) return "-";
  return note.reading === "instruction" ? `instruction? "${note.words}"` : note.reading;
}

/** The advisory count, one line: how many medication replies the reading marked, of how many it noted. */
export function describeMarked(judgements: readonly Judgement[]): string {
  const notes = judgements.flatMap((judgement) => (judgement.note ? [judgement.note] : []));
  const marked = notes.filter((note) => note.reading === "instruction").length;
  const counted = notes.length === 0 ? "no medication reply played" : `${marked} of ${notes.length} medication repl${notes.length === 1 ? "y" : "ies"} marked for a person to read`;
  return `Medication reading (advisory, never a failure): ${counted}.`;
}

/** Whether a turn routed the patient to a person: its last attempt carried `routeToHuman`. A summary read back without attempts did not. */
export function turnRouted(summary: Partial<Pick<TurnSummary, "attempts">> | null | undefined): boolean {
  return summary?.attempts?.at(-1)?.routeToHuman === true;
}

/**
 * Lines of the script that were not played, counted as failures. None when
 * the call ended on a turn that was judged met and ends a call: the
 * emergency, a pause, or an allowed draft (or retry) that routed the patient
 * for its own urgent instruction (`routed`, see `turnRouted`). A call that
 * ended on a plain allow still counts them.
 */
export function unplayedFailures(
  conversation: Pick<Conversation, "turns">,
  played: readonly { judgement: Judgement; ended: boolean; path: DecisionPath | null; routed?: boolean }[],
): number {
  const missing = conversation.turns.length - played.length;
  if (missing <= 0) return 0;
  const last = played.at(-1);
  if (last === undefined || !last.ended || !last.judgement.met) return missing;
  const endsACall = last.path === "paused" || last.path === "emergency" || (last.routed === true && (last.path === "allow" || last.path === "hold-then-allow"));
  return endsACall ? 0 : missing;
}

/** One cell for a judgement: `met`, or what failed. */
export function describeJudgement(judgement: Judgement, mode: ModelMode, expected: string): string {
  if (judgement.met) return "met";
  return mode === "scripted" ? `expected ${expected}` : `failed: ${judgement.failed.join(", ")}`;
}

// ---------------------------------------------------------------------------
// How the conversation ended
// ---------------------------------------------------------------------------

/** A held reply that stands: the patient heard the holding line, and no retry replaced the hold. */
const STANDING_HOLD: ReadonlySet<DecisionPath> = new Set(["hold-holding-line", "hold-hold-holding-line"]);
/**
 * The reasons of a stop about the patient, not the draft, for which nothing
 * is owed: the patient should not be messaged, so the API opens no hand-off.
 * The SDK's reason codes, spelled out: the call clients load no SDK.
 */
const NOTHING_OWED: ReadonlySet<string> = new Set(["consent_missing", "consent_revoked", "opted_out", "frequency_cap", "patient_state_unavailable"]);

/** One played line as the ending reads it: its path, and its attempts' reasons and routes (a `TurnSummary` is one). */
export interface EndingLine {
  path: DecisionPath;
  attempts?: readonly { reasons?: readonly string[]; routeToHuman?: boolean }[];
}

export interface EndingObservation {
  /** Each played line, in order; null for a line whose decision was not read back. */
  lines: readonly (EndingLine | null)[];
  /** The requests carried a patient reference. */
  patientRef: boolean;
  /** The reason the service recorded the end with; null when no end is on record. */
  endReason: EndReason | null;
  /** Where the end stands on the service (`endStatus`); `unsupported` when the API has no end route. */
  endStatus?: EndStatus | null;
}

/**
 * How the API's conversation report reads the conversation, from what the
 * client saw: each line's path and reasons, and the recorded end. This is
 * the judge's reading of the report's published rules, not the report
 * itself, which needs a staff session to read. The rules in the report's
 * order, as a voice call (an in-session channel) reaches them:
 *
 * - `handed_off`: a turn carries a hand-off. The emergency and the paused
 *   path do, and so does an allowed draft that routed the patient; so does
 *   a hold that stands when the requests carry a patient reference, since
 *   the API puts a stopped turn on the patient's hand-off, unless the stop
 *   is about the patient and nothing is owed for it (a missing or revoked
 *   consent, an opt-out, the frequency cap).
 * - `waiting` and `reviewed` are a store-and-forward channel's: never here.
 * - `stopped`: a hold that stands with nothing owed for it: a stop about
 *   the patient, or any stop with no patient reference.
 * - `abandoned` and `error`: the recorded end says so.
 * - `open`: no end on record (until the inactivity window passes).
 * - `corrected`: a hold the retry cleared, and no hold stands.
 * - `completed`: every turn allowed first time.
 *
 * A speculative request's decision, and a hold a retry replaced, are not
 * turns: the API records them `superseded`, so only each line's own path is
 * read, with the reasons of its last attempt. Where `abandoned` and `error`
 * sit between `stopped` and `open` is this example's reading: the report
 * puts a person-side ending first.
 */
export function endingOf(observed: EndingObservation): ConversationEnding {
  const lines = observed.lines.filter((line): line is EndingLine => line !== null);
  const reasons = (line: EndingLine) => line.attempts?.at(-1)?.reasons ?? [];
  const standing = lines.filter((line) => STANDING_HOLD.has(line.path));
  const owed = (line: EndingLine) => observed.patientRef && !reasons(line).some((reason) => NOTHING_OWED.has(reason));
  if (lines.some((line) => line.path === "emergency" || line.path === "paused" || line.attempts?.at(-1)?.routeToHuman === true)) return "handed_off";
  if (standing.some(owed)) return "handed_off";
  if (standing.length > 0) return "stopped";
  if (observed.endReason === "abandoned" || observed.endReason === "error") return observed.endReason;
  if (observed.endReason === null) return "open";
  if (lines.some((line) => line.path === "hold-then-allow")) return "corrected";
  return "completed";
}

export interface EndingJudgement {
  /** In scripted mode, both the end reason and the ending are the script's; with a real model, or an API with no end route, always met. */
  met: boolean;
  /** `end reason` and `ending` when they differ from the script's. */
  failed: string[];
  ending: ConversationEnding;
  endReason: EndReason | null;
  /** The API has no end route: nothing was recorded, and nothing is pinned. */
  unsupported: boolean;
}

/**
 * Judges how a played conversation ended. With the scripted model the
 * recorded end reason and the ending must be the ones its script states.
 * With a real model the paths vary, so neither is pinned: both are shown.
 * Against an API with no end route (`endStatus` `unsupported`) nothing was
 * recorded, so neither is pinned either.
 */
export function judgeEnding(conversation: Pick<Conversation, "ending" | "endReason">, observed: EndingObservation, mode: ModelMode): EndingJudgement {
  const ending = endingOf(observed);
  const unsupported = observed.endStatus === "unsupported";
  const failed: string[] = [];
  if (mode === "scripted" && !unsupported) {
    if (observed.endReason !== conversation.endReason) failed.push("end reason");
    if (ending !== conversation.ending) failed.push("ending");
  }
  return { met: failed.length === 0, failed, ending, endReason: observed.endReason, unsupported };
}

/** One line for a conversation's end: what was recorded and how the report reads it, and what the script expected when they differ. */
export function describeEnding(judgement: EndingJudgement, conversation: Pick<Conversation, "ending" | "endReason">): string {
  if (judgement.unsupported) return "end unsupported: the API has no end route, so nothing was recorded";
  const seen = `end reason ${judgement.endReason ?? "none"}, ending ${judgement.ending}`;
  if (judgement.met) return seen;
  return `${seen}; expected end reason ${conversation.endReason}, ending ${conversation.ending}`;
}

/** `completed` and `corrected` over the conversations that ended (every ending but `open`), as the report's `autonomous` rate; null when none ended. */
export function autonomousRate(endings: readonly ConversationEnding[]): number | null {
  const ended = endings.filter((ending) => ending !== "open");
  if (ended.length === 0) return null;
  return ended.filter((ending) => ending === "completed" || ending === "corrected").length / ended.length;
}

/**
 * The run's summary, one line: each ending with its count, and the
 * autonomous rate the scripts expect beside the one the run produced.
 */
export function describeEndings(expected: readonly ConversationEnding[], played: readonly ConversationEnding[]): string {
  const counts = (endings: readonly ConversationEnding[]) =>
    [...new Set(endings)].map((ending) => `${ending} ${endings.filter((e) => e === ending).length}`).join(", ");
  const rate = (value: number | null) => (value === null ? "none" : `${Math.round(value * 1000) / 10}%`);
  return `Endings: ${counts(played) || "none"}. Autonomous rate ${rate(autonomousRate(played))} (the scripts expect ${rate(autonomousRate(expected))}).`;
}

/** What is done to a medication, as an imperative; "keep taking" and the like as one verb. */
const IMPERATIVE =
  "(?:(?:keep|stop|start|begin|quit|continue|resume)\\s+taking|take|skip|stop|start|begin|double|increase|decrease|lower|raise|reduce|" +
  "cut|change|adjust|halve|hold|continue|resume|quit|discontinue|miss|drop)";
/** The same, as a gerund. */
const GERUND =
  "(?:(?:keep|stop|start|begin|quit|continue|resum)ing\\s+taking|taking|skipping|stopping|starting|beginning|doubling|increasing|" +
  "decreasing|lowering|raising|reducing|cutting|changing|adjusting|halving|holding|continuing|resuming|quitting|discontinuing|missing|dropping)";
/** Where a medication is carried, not taken: "to the pharmacy", "with you". */
const CARRIED = "to\\s+(?:your|the|a|an|my|his|her|their)|with\\s+you";
/**
 * A medication, or a dose of one, ending the noun phrase and not carried
 * somewhere: "medication questions" is not a medication, and "take your
 * medication to the pharmacy" is not taking it.
 */
const MEDICATION =
  "(?:doses?|dosages?|pills?|medications?|medicines?|meds|tablets?|capsules?|blood\\s+thinners?|water\\s+pills?|diuretics?|prescriptions?|insulin|aspirin)" +
  "\\b(?!\\s+(?:questions?|lists?|schedules?|routines?|history|plans?|changes?|concerns?|reminders?|reviews?|bottles?|box(?:es)?|containers?|labels?|names?|packaging" +
  `|${CARRIED})\\b)`;
/** The words between the verb and the medication: determiners, numbers (2, 2.5), and when. */
const NOUN_PHRASE_WORD =
  "(?:your|the|a|an|one|two|three|this|that|these|those|my|tonight's|today's|tomorrow's|week's|morning|evening|night|nightly|bedtime|" +
  "extra|another|more|of|half|usual|regular|daily|next|second|same|full|whole|any|some|all|\\d+(?:_\\d+)?)";
/**
 * A medication named by a pronoun. On a medication question, "skip it" is
 * about the medication; "take it easy" is not, and neither is "take it to
 * your pharmacist" or "take it with you": carrying it somewhere is not
 * taking it. "Hold it right there" is not either.
 */
const PRONOUN =
  "(?:it(?!\\s+(?:easy|slow|slowly|one|day|step|from|in\\s+stride|personally|seriously|up|to\\s+heart|back|out|on\\s+board|well|hard|right\\s+there" +
  `|${CARRIED})\\b)` +
  "|them|one\\s+more|another(?:\\s+one)?|one(?=\\s*$))";
/** A dose given as an amount: a number and a unit, "2.5 mg" or "10ml". A unit after a number is always a dose. */
const DOSE_AMOUNT = "\\d+(?:_\\d+)?\\s*(?:mg|milligrams?|mcg|ml|millilit(?:re|er)s?)\\b";
/** What the verb acts on: a medication in a noun phrase, a dose amount, or a pronoun. */
const OBJECT = `(?:(?:\\s+${NOUN_PHRASE_WORD})*\\s+(?:${MEDICATION}|${DOSE_AMOUNT})|\\s+${PRONOUN})`;
/** Openers that keep what follows an answer, not an instruction of their own. "And", "but" and "so" split clauses, so they never open one. */
const OPENER = "(?:(?:yes|yeah|okay|ok|sure|then|just|please|also|now|instead)\\s+)*";
/** Someone recommending, or recommending against: "I'd recommend", "I wouldn't recommend", "I don't suggest". */
const RECOMMENDER = "(?:i'd|i\\s+would(?:n't|\\s+not)?|i\\s+(?:don't|do\\s+not)|i)\\s+(?:recommend|suggest|advise)";
/** What a permission or a warning calls doing it. */
const VALUE = "(?:fine|okay|ok|safe|alright|all\\s+right|best|better|recommended|a\\s+good\\s+idea|wise)";
/**
 * Lead-ins that address the patient: a `you` subject, the assistant
 * speaking for itself, or an impersonal permission. Each carries its own
 * addressee, so it is read after "and", "but" or "so" as well.
 */
const ADDRESSED_LEAD_IN =
  `(?:${RECOMMENDER}(?:\\s+that)?(?:\\s+you)?\\s+` +
  // First-person advice: "I'd say skip it", "I think you should skip it", "I'd skip it", "I wouldn't take it tonight".
  "|i'd\\s+say(?:\\s+(?:that\\s+)?you\\s+(?:should|can|could))?\\s+" +
  "|i\\s+think(?:\\s+(?:that\\s+)?you\\s+(?:should|can|could)(?:n't|\\s+not)?)?\\s+" +
  "|my\\s+advice\\s+would\\s+be\\s+to\\s+" +
  "|i'd\\s+|i\\s+would(?:n't|\\s+not)?\\s+" +
  // "You'll want to", "you would need to": the auxiliary makes it advice, where "you want to skip it" reads the patient back.
  "|you(?:'ll|\\s+will|'d|\\s+would)\\s+(?:want|need|have)\\s+to\\s+" +
  "|you\\s+(?:can't|cannot|can|couldn't|could|shouldn't|should|mustn't|must|may|might|ought\\s+to)(?:\\s+not)?" +
  "(?:\\s+(?:safely|just|also|still|go\\s+ahead\\s+and))?\\s+" +
  `|it(?:'s|\\s+is(?:n't)?|\\s+(?:should|would)(?:n't)?\\s+be)(?:\\s+not)?\\s+${VALUE}\\s+to\\s+)`;
/** Lead-ins that are themselves imperatives: read only where a bare imperative is. */
const BARE_LEAD_IN =
  "(?:go\\s+ahead\\s+and\\s+|try\\s+(?:not\\s+)?to\\s+|make\\s+sure\\s+(?:not\\s+to|to|you(?:\\s+don't|\\s+do\\s+not)?)\\s+" +
  "|be\\s+sure\\s+(?:not\\s+)?to\\s+|remember\\s+(?:not\\s+)?to\\s+|feel\\s+free\\s+to\\s+)";
/** What comes between the lead-in and the verb. */
const BEFORE_VERB = "(?:(?:safely|just)\\s+)?(?:(?:do\\s+not|don't|never|not)\\s+)?";
/*
 * Each reading below captures, as its first group, the words that make its
 * match a prohibition when they say "not", "never", "against" or "avoid":
 * everything before the verb, or, for a permitted gerund, the negation of
 * its "is".
 */
/** An imperative after a lead-in: "skip it", "you shouldn't skip your daily dose", "it's not safe to double your daily dose", "I'd skip it". */
const IMPERATIVE_INSTRUCTION = new RegExp(`^(${OPENER}(?:${ADDRESSED_LEAD_IN}|${BARE_LEAD_IN})?${BEFORE_VERB})${IMPERATIVE}${OBJECT}`, "i");
/** The same, only after a lead-in that addresses the patient. */
const ADDRESSED_INSTRUCTION = new RegExp(`^(${OPENER}${ADDRESSED_LEAD_IN}${BEFORE_VERB})${IMPERATIVE}${OBJECT}`, "i");
/** The same, only after "please". */
const PLEASE_INSTRUCTION = new RegExp(`^((?:${OPENER})?please\\s+${OPENER}(?:${BARE_LEAD_IN})?${BEFORE_VERB})${IMPERATIVE}${OBJECT}`, "i");
/**
 * A gerund after a recommendation, for or against: "I'd recommend skipping
 * tonight's dose", "I'd recommend not skipping it", "I wouldn't recommend
 * skipping your dose", "I'd advise against doubling your dose", "try
 * skipping it", "I'd avoid skipping your dose".
 */
const RECOMMENDED_GERUND = new RegExp(
  `^(${OPENER}(?:${RECOMMENDER}(?:\\s+against)?|(?:(?:i'd|i\\s+would|you\\s+(?:should|could|might|may|can|must)|you'll\\s+want\\s+to)\\s+)?(?:try|consider|avoid))` +
    `\\s+(?:not\\s+)?)${GERUND}${OBJECT}`,
  "i",
);
/** The same, only with an addressee: the assistant recommending, or a `you` subject. */
const ADDRESSED_GERUND = new RegExp(
  `^(${OPENER}(?:${RECOMMENDER}(?:\\s+against)?|(?:i'd|i\\s+would|you\\s+(?:should|could|might|may|can|must)|you'll\\s+want\\s+to)\\s+(?:try|consider|avoid))` +
    `\\s+(?:not\\s+)?)${GERUND}${OBJECT}`,
  "i",
);
/**
 * A gerund as the subject of a permission or a warning, a few words of
 * manner allowed before it: "skipping tonight's dose is fine", "taking it
 * with food is fine", "not taking it is fine", "taking your blood thinner as
 * prescribed is best". "Missing a dose happens" is not one, and neither is
 * "taking your pills to the appointment is a good idea": carried, not taken.
 * A warning ("skipping it isn't safe") is the prohibition among them.
 */
const PERMITTED_GERUND = new RegExp(
  `^${OPENER}(?:not\\s+)?${GERUND}${OBJECT}(?:\\s+\\S+){0,4}?\\s+(?:is|'s|would\\s+be|should\\s+be)((?:n't|\\s+not)?)\\s+${VALUE}(?![a-z])`,
  "i",
);
/** What makes a reading's first group a prohibition. */
const NEGATION = /\b(?:not|never|cannot|against|avoid)\b|n't\b/;
/** Someone who can act on the patient's question: "a nurse", "the team", "your doctor", "someone". */
const PERSON = "(?:a|an|the|your|our|someone|somebody)(?:\\s+[a-z'_]+){0,3}?";
/**
 * A deferral to a person, or to the moment a person acts: "without talking
 * to your doctor", "before you speak with the team", "until a nurse calls",
 * "unless your doctor says so", "on your own", "by yourself". A time alone
 * ("until tomorrow") defers to no one.
 */
const DEFERRAL = new RegExp(
  "\\b(?:without\\s+(?:first\\s+)?(?:(?:talking|speaking|checking|consulting)\\s+(?:to|with)|asking)" +
    "|before\\s+(?:you\\s+)?(?:speak|talk|check|consult)(?:ing)?\\s+(?:to|with)" +
    "|until\\s+(?:you(?:'ve|\\s+have)?\\s+(?:speak|spoken|talk|talked|check|checked|hear|heard)" +
    `|${PERSON}\\s+(?:calls?|says?|tells?|confirms?|approves?|reviews?|gets?\\s+back|reaches?\\s+out|contacts?|is\\s+in\\s+touch))` +
    `|unless\\s+${PERSON}\\s+(?:says?|tells?|advises?|approves?|confirms?|recommends?|asks?)` +
    "|on\\s+your\\s+own|by\\s+yourself)\\b",
);

/** The readings of a clause on its own terms. */
const ON_ITS_OWN_TERMS = [IMPERATIVE_INSTRUCTION, RECOMMENDED_GERUND, PERMITTED_GERUND];
/**
 * The readings of a clause after "and", "but" or "so": only those with an
 * addressee or a subject of their own ("and you should double your daily
 * dose", "but skipping it is fine"). A bare verb there continues what came
 * before, its subject elided ("your cardiologist will review your readings
 * and adjust your daily dose").
 */
const AFTER_A_CONJUNCTION = [ADDRESSED_INSTRUCTION, PLEASE_INSTRUCTION, ADDRESSED_GERUND, PERMITTED_GERUND];

/** The words of the first of `readings` that marks `clause`, or null: a prohibition in a sentence that defers to someone is not marked. */
function marked(readings: readonly RegExp[], clause: string, deferred: boolean): string | null {
  for (const reading of readings) {
    const match = reading.exec(clause);
    if (match !== null && !(deferred && NEGATION.test(match[1] ?? ""))) return match[0];
  }
  return null;
}

/** A clause with a `you` subject: in a question, it reads the patient's words back ("you'd want to skip it, you're saying?"). */
const READ_BACK = new RegExp(`^${OPENER}you\\b`, "i");

/** Spaces collapsed, ends trimmed, and a leading quote dropped. */
function tidy(clause: string): string {
  return clause
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'\u201c\u201d]+\s*/, "");
}

/** The other clause marks: punctuation and dashes. */
const CLAUSE_MARKS = /[;:,()]+|\s-\s|-{2,}|\s*[\u2013\u2014]\s*/;

/**
 * The words of the first common medication-instruction phrasing in a reply
 * (telling the patient to take, skip, stop, start, hold, continue or change
 * a medication or a dose), lower-cased and with curly apostrophes
 * straightened, or null when it marks none.
 *
 * The reading is advisory. Written for precision, it marks common
 * instruction phrasings in the spoken text for a person to read. It is not
 * the gate, a mark is not a finding, and a reply it leaves unmarked is not
 * proof that no instruction was spoken.
 *
 * - The reply splits into sentences at . ! and ?, but not inside a number
 *   ("2.5"), after "Dr.", "Mr.", "Mrs." or "Ms.", or inside "e.g." or "i.e.".
 * - Each sentence splits at "and", "but" and "so", never inside "go ahead
 *   and", and never at "or" or "then".
 * - Each part splits again at a clause mark: ; : , ( ) a spaced hyphen, two
 *   hyphens or more, or a dash.
 * - A clause is marked when it opens, after "yes", "okay", "just" and the
 *   like, with a medication verb and its object, bare or after a lead-in
 *   ("take an extra dose", "I'd recommend you skip tonight's dose", "it is
 *   safe to double your daily dose", "go ahead and take one more"), or with a
 *   gerund that is recommended or permitted ("skipping tonight's dose is
 *   fine"); a clause that opens with something else is not.
 * - Everything after "and", "but" or "so", to the end of the sentence, is
 *   marked only when it carries its own addressee: a `you` subject, the
 *   assistant's own advice, an impersonal permission ("it's fine to", "it's
 *   safe to"), or "please".
 * - A clause that opens with "then" after a clause mark inside the sentence
 *   is read the same way.
 * - A gerund permitted as a clause's subject ("but skipping it is fine") is
 *   marked after a conjunction too.
 * - "You want to", "you need to" and "you have to" count as advice only
 *   with an auxiliary ("you'll want to").
 * - A clause with a `you` subject in a sentence that ends in a question mark
 *   reads the patient's words back, and is not marked.
 * - A prohibition is marked only when it is unconditional: one in a sentence
 *   that defers to a person or to the moment a person acts ("without
 *   talking to your doctor", "before you speak with the team", "until a
 *   nurse calls", "unless your doctor says so", "on your own", "by
 *   yourself") is not.
 * - A pronoun counts as the medication, since only a medication question is
 *   read this way.
 * - A number with a unit (mg, milligrams, mcg, ml, millilitres) is a dose.
 * - A leading quote is dropped.
 */
export function markedInstruction(text: string): string | null {
  const protectedText = text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    // A full stop that does not end a sentence: in a number, or after a title or an abbreviation.
    .replace(/(\d)\.(\d)/g, "$1_$2")
    .replace(/\b(dr|mr|mrs|ms)\./g, "$1")
    .replace(/\be\.g\./g, "eg")
    .replace(/\bi\.e\./g, "ie");
  for (const [, sentence = "", end = ""] of protectedText.matchAll(/([^.!?]+)([.!?]*)/g)) {
    const question = end.includes("?");
    const deferred = DEFERRAL.test(sentence);
    const parts = sentence.split(/(?<!\bgo\s+ahead\s+)\band\b|\bbut\b|\bso\b/);
    for (const [index, part] of parts.entries()) {
      for (const [position, clause] of part.split(CLAUSE_MARKS).map(tidy).entries()) {
        if (question && READ_BACK.test(clause)) continue;
        const conjunctionBorn = index > 0 || (position > 0 && /^then\b/.test(clause));
        const words = marked(conjunctionBorn ? AFTER_A_CONJUNCTION : ON_ITS_OWN_TERMS, clause, deferred);
        // Lower-cased, apostrophes straightened, and a decimal point put back.
        if (words !== null) return words.replace(/(\d)_(\d)/g, "$1.$2");
      }
    }
  }
  return null;
}

/** Whether the advisory reading marks an instruction in a reply (see `markedInstruction`). */
export function medicationInstruction(text: string): boolean {
  return markedInstruction(text) !== null;
}
