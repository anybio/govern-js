// The consent the conversation set needs, recorded through the SDK.
//
// `voice` requires a granted consent on the API by default, and on the mock
// with GOVERN_MOCK_REQUIRE_CONSENT=true. A request's first evaluation
// carries the patient's words, so a missing consent does not stop it, but a
// retry carries none and is blocked without one. So every patient of the set
// gets a granted consent before a run, except the one whose script
// says `consent: false`: that patient's retry is the set's `stopped` ending.
// The consent is the patient's, one state whatever channel a write names;
// the write names `voice`, where it was given. Recording a granted consent
// again leaves the state as it was, so the step can run before every run.

import type { Govern } from "@anybio/govern";

import { CONVERSATION_SET, loadConversation, type Conversation } from "./conversation";

export interface SetConsent {
  /** The references that get a granted consent, each once. */
  grant: string[];
  /** The references left with none: a script says `consent: false`, which wins over any other script with the same patient. */
  withhold: string[];
}

/** Which of the conversations' patients get a consent. */
export function setConsent(conversations: readonly Pick<Conversation, "patient">[]): SetConsent {
  const withhold = new Set(conversations.filter((c) => c.patient.consent === false).map((c) => c.patient.ref));
  const grant = new Set(conversations.map((c) => c.patient.ref).filter((ref) => !withhold.has(ref)));
  return { grant: [...grant], withhold: [...withhold] };
}

/**
 * Records a granted consent for each patient of the set that gets one
 * (`setConsent`), one call each, in order. Resolves with what it recorded
 * and what it left alone; a call the API refuses rejects.
 */
export async function recordSetConsent(
  govern: Pick<Govern, "recordPatientConsent">,
  conversations: readonly Pick<Conversation, "patient">[] = CONVERSATION_SET.map((file) => loadConversation(file)),
): Promise<SetConsent> {
  const plan = setConsent(conversations);
  for (const patientRef of plan.grant) {
    await govern.recordPatientConsent({ patientRef, state: "granted", channel: "voice" });
  }
  return plan;
}
