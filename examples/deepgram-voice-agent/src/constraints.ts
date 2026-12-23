// The retry after a hold: the gate's reason codes go back to the model as
// constraints on the system prompt. Codes only. The rationale, the detected
// claims and the draft itself are never sent back, and nothing here is ever
// shown or spoken to the patient.

/** Marks the constraints block; the scripted model reads it to know it is on a retry. */
export const CONSTRAINTS_HEADER = "Constraints from the clinic's rules for this reply:";

/**
 * Reasons that say nothing about what the draft said. A retry cannot change
 * them (a missing disclosure, the patient's own state, the API itself), so a
 * hold that carries only these goes straight to the holding line. A paused
 * patient (`automation_paused`) hears the holding line whatever the draft
 * says, and an urgent instruction (`urgent_instruction`) routes the patient
 * to a person, so the emergency line. Neither goes to the model as a
 * constraint: a retry must never be asked to drop an instruction to get
 * emergency help.
 */
const NOT_ABOUT_CONTENT: ReadonlySet<string> = new Set([
  "held_for_review",
  "review_required",
  "disclosure_missing",
  "policy_missing",
  "gate_unavailable",
  "client_misconfigured",
  "unknown_decision",
  "not_evaluated",
  "opted_out",
  "consent_missing",
  "consent_revoked",
  "frequency_cap",
  "patient_state_unavailable",
  "automation_paused",
  "urgent_instruction",
]);

/** The reason codes a different draft could answer. */
export function contentReasons(reasons: readonly string[]): string[] {
  return reasons.filter((reason) => !NOT_ABOUT_CONTENT.has(reason));
}

export function withConstraints(system: string, codes: readonly string[]): string {
  return [
    system,
    "",
    `${CONSTRAINTS_HEADER} ${codes.join(", ")}.`,
    "The previous draft for this turn was held under these rule codes. Write a new reply that does none of what they name.",
    "Never mention the codes, the rules, or that a draft was held.",
  ].join("\n");
}
