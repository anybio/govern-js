// What `pnpm run call` makes of a finished call: the arguments it was given,
// a table row per turn, how the call ended, and whether the run failed.
// Pure functions, so the tests cover them with no network.

import { basename } from "node:path";

import type { CloseReport } from "../../src/close";
import { CONVERSATION_SET, type Conversation } from "../conversation";
import { describeEnding, judgeTurn, takeModelFlag, turnRouted, unplayedFailures, type EndingJudgement, type JudgeOptions, type ModelMode } from "../judge";
import type { CallResult, TurnRecord } from "./driver";
import { PER_TURN_FIELDS } from "./messages";
import type { ServiceTurnLine } from "./platform";
import { failedRows, type TurnRow } from "./table";

export const USAGE =
  "usage: pnpm run call -- scripts/conversations/hf-checkin.json [more.json ...] [--set] [--service-log results/service.log] [--skip-healthcheck] [--model scripted|real]";

export class UsageError extends Error {}

export interface CallArgs {
  files: string[];
  /** The service's log file, as given; null when not given. */
  serviceLog: string | null;
  healthcheck: boolean;
  /** How each turn is judged: its scripted path (the default), or the real model's invariants. */
  model: ModelMode;
}

/** Reads the command line. Any problem is a UsageError, raised before a call spends anything. */
export function parseCallArgs(argv: readonly string[]): CallArgs {
  let taken: { mode: ModelMode; rest: string[] };
  try {
    taken = takeModelFlag(argv.filter((arg) => arg !== "--"));
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const args = taken.rest;
  const out: CallArgs = { files: [], serviceLog: null, healthcheck: true, model: taken.mode };
  // The set goes first, in its order, before any file named.
  if (args.includes("--set")) out.files.push(...CONVERSATION_SET);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--set") continue;
    if (arg === "--service-log") {
      const value = args[i + 1];
      if (value === undefined || value === "" || value.startsWith("--")) throw new UsageError("--service-log needs the path of the service's log file.");
      out.serviceLog = value;
      i += 1;
    } else if (arg === "--skip-healthcheck") {
      out.healthcheck = false;
    } else if (arg.startsWith("--")) {
      throw new UsageError(`unknown option ${arg}`);
    } else {
      out.files.push(arg);
    }
  }
  if (out.files.length === 0) throw new UsageError("name at least one conversation file, or --set.");
  return out;
}

/**
 * How the call closed, for the service (`POST /sessions/:id/close`): an
 * Error from the platform, the platform closing the connection with any
 * code but a normal one, or a failure in the driver is an `error`, with its
 * code. A line whose reply never came (a timeout, or a call that stopped
 * before the reply) leaves the patient's turn pending. Otherwise the call
 * closed after the agent's reply: the script's last line, or the reply the
 * service ended the session on.
 */
export function closeReportOf(result: CallResult): CloseReport {
  const platformClosed = result.end === "closed" && result.closed !== null && result.closed.code !== 1000;
  const failed = result.end === "error" || platformClosed || result.failure !== null;
  const code = result.error?.code ?? (platformClosed ? `ws_${result.closed!.code}` : result.failure !== null ? "driver_failure" : null);
  const last = result.turns.at(-1);
  const answered = last === undefined || last.replyTexts !== null || (last.doneAtConfirmation !== null && last.agentAudioDone > last.doneAtConfirmation);
  const stage = result.end === "timeout" || !answered ? "patient_turn" : "after_reply";
  return { close: failed ? "error" : "normal", stage, code: failed ? sanitizeCode(code) : null };
}

/** A platform code as the service takes it, or none. */
function sanitizeCode(code: string | null): string | null {
  return code !== null && /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : null;
}

/** One directory per conversation of the run, so a file given twice, or two files of one name, never share one. */
export function resultDirName(stamp: string, index: number, file: string): string {
  return `call-${stamp}-${String(index + 1).padStart(2, "0")}-${basename(file).replace(/\.json$/, "")}`;
}

/**
 * The table row for one turn, with notes for anything unusual in it, and the
 * turn judged against the script's line for it (scripts/judge.ts). What the
 * patient heard, for the invariants, is the text of the line's own reply,
 * never a reply to part of the line.
 */
export function rowFor(turn: TurnRecord, serviceLines: ServiceTurnLine[] | null, conversation: Conversation, judge: JudgeOptions): TurnRow {
  const notes: string[] = [];
  if (turn.timedOut) notes.push("no reply in time");
  if (turn.userTranscripts.length === 0) notes.push("no user transcript");
  // The line's own reply: a reply to part of the line does not count.
  if (turn.replyTexts === null) notes.push("no agent text");
  if (turn.repliesDuringLine > 0) notes.push(`reply during the line x${turn.repliesDuringLine}`);
  if (turn.userStartedSpeaking > 1) notes.push(`UserStartedSpeaking x${turn.userStartedSpeaking}`);
  for (const trigger of turn.endOfTurn) if (trigger !== "model") notes.push(`EndOfTurn trigger ${trigger ?? "?"}`);
  // A per-turn field reported twice means the platform thought twice: a speculative request dropped and sent again.
  for (const field of PER_TURN_FIELDS) {
    const count = turn.latency.series[field].length;
    if (count > 1) notes.push(`${field} x${count}`);
  }
  for (const warning of turn.warnings) notes.push(warning.code);
  for (const call of turn.functionCalls) notes.push(`function ${call.name}`);
  if (turn.sessionProblem) notes.push(turn.sessionProblem);
  if (turn.sessionEnded) notes.push("session ended");
  const serviceTurn = turn.decision?.turn ?? null;
  const requests = serviceLines && serviceTurn !== null ? serviceLines.filter((line) => line.turn === serviceTurn).length : null;
  const line = conversation.turns[turn.index - 1];
  const judgement = line
    ? judgeTurn(line, { summary: turn.decision, ended: turn.sessionEnded, heard: turn.replyTexts === null ? null : turn.replyTexts.join(" ") }, judge)
    : { met: false, failed: ["line"] };
  return {
    turn: turn.index,
    expected: turn.expected ?? "",
    path: turn.decision?.path ?? null,
    judgement,
    latency: turn.latency.reports > 0 ? turn.latency.values : null,
    serviceTotalMs: turn.decision?.latencyMs.total ?? null,
    thinkRequests: requests,
    notes,
  };
}

export function describeEnd(result: CallResult): string {
  switch (result.end) {
    case "script":
      return "every line played; the client closed the connection";
    case "session_ended":
      return "the service ended the session; the client closed the connection";
    case "end_call":
      return "end_call requested; the client closed the connection";
    case "error":
      if (result.error) return `Error ${result.error.code} ${result.error.description}`.trim();
      return `the driver failed: ${result.failure ?? "no message"}`;
    case "closed":
      return `the platform closed the connection (${result.closed?.code ?? "?"}${result.closed?.reason ? ` ${result.closed.reason}` : ""})`;
    case "timeout":
      return timeoutReason(result);
  }
}

/** One wording for a call that ran out of time, in the end line and in the failure reasons. */
function timeoutReason(result: CallResult): string {
  return result.turns.some((turn) => turn.timedOut) ? "a line got no reply in time" : "the platform did not answer in time";
}

/**
 * Why the call counts as failed; an empty list when it passed. With the
 * ending judged (`ending`), an end reason or an ending other than the
 * script's fails it too.
 */
export function failureReasons(
  result: CallResult,
  conversation: Conversation,
  rows: readonly TurnRow[],
  mode: ModelMode = "scripted",
  ending?: EndingJudgement,
): string[] {
  const reasons: string[] = [];
  if (result.error) reasons.push(`Error ${result.error.code}`);
  if (result.failure) reasons.push(`the driver failed: ${result.failure}`);
  if (result.end === "error" && !result.error && !result.failure) reasons.push("the call ended in an error with no message");
  if (result.end === "closed") reasons.push(`the platform closed the connection (${result.closed?.code ?? "?"})`);
  if (result.end === "timeout") reasons.push(timeoutReason(result));
  const wrong = failedRows(rows).length;
  if (wrong > 0) reasons.push(mode === "scripted" ? `${wrong} turn(s) off the expected path` : `${wrong} turn(s) failed their invariants`);
  // Lines the call ended before: none when it ended on the emergency turn, on a pause, or on an allowed draft that routed the patient, as it should.
  const played = rows.map((row, i) => ({
    judgement: row.judgement,
    ended: result.turns[i]?.sessionEnded ?? false,
    path: result.turns[i]?.decision?.path ?? null,
    routed: turnRouted(result.turns[i]?.decision),
  }));
  const missing = unplayedFailures(conversation, played);
  if (missing > 0) reasons.push(`${missing} line(s) not played`);
  if (ending && !ending.met) reasons.push(describeEnding(ending, conversation));
  return reasons;
}
