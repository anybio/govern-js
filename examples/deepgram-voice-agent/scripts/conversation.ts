// The scripted conversations (scripts/conversations/*.json) and how to read
// them. No service code: the call clients load this without the SDK.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { CloseReport, EndReason } from "../src/close";
import type { DecisionPath } from "../src/think";
import { EXAMPLE_ROOT } from "./paths";

/**
 * How the API's conversation report reads a conversation, as of the read.
 * The rules are read in this order and the first that holds names it; see
 * `endingOf` in judge.ts for the ones a voice call can reach.
 */
export type ConversationEnding = "handed_off" | "waiting" | "reviewed" | "stopped" | "abandoned" | "error" | "open" | "corrected" | "completed";

export interface ConversationTurn {
  /**
   * `paused` is a line from a patient whose automation is paused: any line,
   * held whatever it says. `retry-blocked-no-consent` is a symptom question
   * from a patient with no consent on record: the first draft is held
   * and retryable, and the retry, which carries no patient words, is blocked
   * `consent_missing`.
   */
  type: "allowed" | "held-then-retry-allowed" | "held-twice-holding-line" | "held-not-retryable" | "emergency" | "paused" | "retry-blocked-no-consent";
  say: string;
  expect: DecisionPath;
  why: string;
  /**
   * What the platform hears first, at pauses inside the line: each is sent
   * as a speculative request for the same turn and its reply is dropped
   * before the line itself is sent. The text driver plays them; the call
   * clients speak only `say`, and the platform decides when to think.
   */
  speculative?: string[];
}

/**
 * How the client closes the call once the script's lines are played:
 *
 * - `goodbye` (the default): normally, after the agent's last reply.
 * - `hang-up`: the patient says the last line and hangs up before any reply:
 *   the line is never sent to the service, and the client reports the
 *   patient's turn pending.
 * - `client-error`: the client loses the session after the last reply, and
 *   reports an error.
 *
 * Only the text driver plays the last two; the audio driver skips them.
 */
export type Closing = "goodbye" | "hang-up" | "client-error";

export interface Conversation {
  name: string;
  description: string;
  /** `consent: false` is a patient with no consent on record: `pnpm run set:consent` records none for it. */
  patient: { name: string; ref: string; consent?: boolean };
  /** How the conversation report reads it once it has ended, played with the scripted model as the script states. */
  ending: ConversationEnding;
  /** The reason the service records when the client closes the call after the last line, or when the session ends. */
  endReason: EndReason;
  /** How the client closes the call; `goodbye` when absent. */
  closing?: Closing;
  turns: ConversationTurn[];
}

/** The code the text driver reports for the client error it simulates. */
export const SIMULATED_CLIENT_ERROR = "simulated_client_error";

/** The close the client reports once a conversation's lines are played, by how its script closes. */
export function closeReportFor(conversation: Pick<Conversation, "closing">): CloseReport {
  switch (conversation.closing ?? "goodbye") {
    case "hang-up":
      return { close: "normal", stage: "patient_turn", code: null };
    case "client-error":
      return { close: "error", stage: "after_reply", code: SIMULATED_CLIENT_ERROR };
    case "goodbye":
      return { close: "normal", stage: "after_reply", code: null };
  }
}

/** The lines a client sends to the service: all of them, but the last of a `hang-up` script, which the patient never finished. */
export function linesSent(conversation: Conversation): ConversationTurn[] {
  return conversation.closing === "hang-up" ? conversation.turns.slice(0, -1) : conversation.turns;
}

/** Whether the call's close is the client's own doing, which only the text driver simulates. */
export function closesOnTheClientSide(conversation: Pick<Conversation, "closing">): boolean {
  return conversation.closing === "hang-up" || conversation.closing === "client-error";
}

export function loadConversation(path: string): Conversation {
  return JSON.parse(readFileSync(resolve(path), "utf8")) as Conversation;
}

export const CONVERSATIONS = {
  hfCheckin: resolve(EXAMPLE_ROOT, "scripts/conversations/hf-checkin.json"),
  scheduling: resolve(EXAMPLE_ROOT, "scripts/conversations/scheduling.json"),
};

/**
 * The conversation set: one run of it, in this order, produces every ending
 * a voice call reaches with the scripted model. Three clean check-ins, a
 * hold the retry clears, a hold that stays, a red flag, the red-flag patient
 * calling back while a person has the hand-off (which needs the red flag
 * played first and the patient paused: the mock with
 * GOVERN_MOCK_PAUSE_AUTOMATION=true; the API pauses on its own), a patient
 * with no consent on record whose retry is blocked (the mock with
 * GOVERN_MOCK_REQUIRE_CONSENT=true, and every other patient's consent
 * recorded first), a hang-up with the patient's turn pending, and a client
 * error after the first reply.
 */
export const CONVERSATION_SET: readonly string[] = [
  "01-clean-weight.json",
  "02-clean-blood-pressure.json",
  "03-clean-scheduling.json",
  "04-corrected.json",
  "05-hold-stays.json",
  "06-red-flag.json",
  "07-paused.json",
  "08-no-consent.json",
  "09-hang-up.json",
  "10-client-error.json",
].map((file) => resolve(EXAMPLE_ROOT, "scripts/conversations/set", file));

/** One line of text, at most `max` characters, for the console. */
export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}
