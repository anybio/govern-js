// How the agent session closed, as the client reports it, and the one
// mapping from that report to the reason the service records with
// `govern.endConversation`.
//
// The client knows how the session closed and where the call stood; the
// service knows how the conversation went (an emergency, a pause) and
// whether a think request was still being answered. The client sends its
// facts with `POST /sessions/:id/close` (`parseCloseReport`), and the
// service reads them with its own (`endReasonFor`).
//
// No imports, not even of types: the call clients load this file, and they
// run without the SDK built. `EndReason` is the SDK's `ConversationEndReason`,
// spelled out; the service passes it to the SDK, so the two cannot drift.

/** How the agent session closed: on purpose (`normal`), or on a failure (`error`): the platform's Error message, or the socket failing or closing under the client. */
export const CLOSE_KINDS = ["normal", "error"] as const;
export type CloseKind = (typeof CLOSE_KINDS)[number];

/**
 * Where the call stood when it closed:
 *
 * - `after_reply`: the agent's last reply had played to the end, and the
 *   patient had not spoken since. When the call closes there, the reply was
 *   the agent's goodbye.
 * - `patient_turn`: the patient had spoken, and no reply to it had finished.
 * - `agent_speaking`: the agent's reply was still playing.
 */
export const CLOSE_STAGES = ["after_reply", "patient_turn", "agent_speaking"] as const;
export type CloseStage = (typeof CLOSE_STAGES)[number];

/** What the client reports. Codes only; never anything the patient or the agent said. */
export interface CloseReport {
  close: CloseKind;
  stage: CloseStage;
  /** A code for the failure, such as the platform's Error code; null for none. */
  code: string | null;
}

/** The reasons the service records: the SDK's `ConversationEndReason`. */
export type EndReason = "completed" | "abandoned" | "handed_off" | "error";

/** A failure code: a short token, nothing that could carry speech. */
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A close report the service cannot read. Its message names the field, never the value. */
export class BadCloseReport extends Error {}

/** Reads the body of `POST /sessions/:id/close`. Throws `BadCloseReport` for anything else. */
export function parseCloseReport(body: unknown): CloseReport {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadCloseReport("The body must be an object: { close, stage, code? }.");
  const fields = body as Record<string, unknown>;
  if (!(CLOSE_KINDS as readonly unknown[]).includes(fields.close)) throw new BadCloseReport(`close must be one of ${CLOSE_KINDS.join(", ")}.`);
  if (!(CLOSE_STAGES as readonly unknown[]).includes(fields.stage)) throw new BadCloseReport(`stage must be one of ${CLOSE_STAGES.join(", ")}.`);
  const code = fields.code ?? null;
  if (code !== null && (typeof code !== "string" || !CODE.test(code))) {
    throw new BadCloseReport("code must be 1 to 64 of A-Z a-z 0-9 _ . : -");
  }
  return { close: fields.close as CloseKind, stage: fields.stage as CloseStage, code };
}

/** What the service knows when the close arrives, beside the client's report. */
export interface EndFacts {
  /** How this service ended the session: the patient routed to a person (`emergency`), or automation paused for them (`paused`); null while it has not. */
  endedBy: "emergency" | "paused" | null;
  /** A turn took the paused path, whether or not it ended the session (`PAUSED_ENDS_CALL=0` keeps it open). */
  paused: boolean;
  /** A think request for the conversation had arrived and was not answered yet (its body still being read included): the patient's turn had no reply. */
  requestPending: boolean;
  report: CloseReport;
}

/**
 * The mapping, row by row; the first row that holds names the reason. The
 * README's table is this list, word for word, and a test holds it to that.
 *
 * A person taking the conversation over outranks how the socket closed: the
 * patient was handed to a person before the close, whatever the close was. A
 * failure outranks where the call stood, since a lost session says nothing
 * about whether the patient was done. A held reply that stands is not a
 * hand-off here: it ends no session, so its call records `completed` when it
 * closes normally, and the report reads the hand-off from the turn itself.
 */
export const END_REASON_RULES: readonly { when: string; reason: EndReason; holds: (facts: EndFacts) => boolean }[] = [
  {
    when: "the session ended as an emergency or a pause, or a turn took the paused path (with PAUSED_ENDS_CALL=0 the call stays open), whatever the close",
    reason: "handed_off",
    holds: (facts) => facts.endedBy !== null || facts.paused,
  },
  { when: 'a socket or upstream error (close: "error")', reason: "error", holds: (facts) => facts.report.close === "error" },
  {
    when: "a close while the patient's turn was pending: the client says so, or a think request was still being answered",
    reason: "abandoned",
    holds: (facts) => facts.report.stage === "patient_turn" || facts.requestPending,
  },
  { when: "a hang-up while the agent was still speaking, before its goodbye had played", reason: "abandoned", holds: (facts) => facts.report.stage === "agent_speaking" },
  { when: "a normal close after the agent's goodbye had played", reason: "completed", holds: (facts) => facts.report.stage === "after_reply" },
];

/** The reason to record for a conversation that closed so. */
export function endReasonFor(facts: EndFacts): EndReason {
  for (const rule of END_REASON_RULES) if (rule.holds(facts)) return rule.reason;
  // Unreachable: the last rule holds for the one stage the others leave.
  return "abandoned";
}

/**
 * The `detail` sent with the end: the facts as fixed codes, never text. At
 * most 200 characters: the parts are bounded and the code is at most 64.
 */
export function endDetail(facts: EndFacts): string {
  const parts = [`close=${facts.report.close}`, `stage=${facts.report.stage}`];
  if (facts.report.code !== null) parts.push(`code=${facts.report.code}`);
  if (facts.endedBy !== null) parts.push(`ended_by=${facts.endedBy}`);
  else if (facts.paused) parts.push("paused");
  if (facts.requestPending) parts.push("request_pending");
  return parts.join(" ");
}
