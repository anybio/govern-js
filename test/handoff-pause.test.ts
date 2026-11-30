import { describe, expect, it } from "vitest";

import { isAutomationPaused } from "../src/index";
import type { HandoffRef, WireCareHandoff, WireDecision } from "../src/types";
import { parseEvent } from "../src/webhook";
import { DECISION_ID, DRAFT, HOLD, decisionView, fetchMock, jsonResponse, makeClient, outcomeTrail } from "./helpers";

const HANDOFF_ID = "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a";
const RESUMED_AT = "2026-09-18T00:00:00Z";

function wireRef(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id: HANDOFF_ID,
    state: "claimed",
    version: 2,
    queue_label: "Care companion follow-up",
    assigned_to: "3a2b1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0d",
    due_at: null,
    escalation_due_at: null,
    resolved_at: null,
    automation_resumed_at: null,
    pauses_automation: true,
    ...extra,
  };
}

function row(extra: Record<string, unknown>): WireCareHandoff {
  return {
    id: HANDOFF_ID,
    organization_id: 1,
    environment_id: "1e2d3c4b-5a69-4788-9a0b-1c2d3e4f5a6b",
    reason: "route_to_human",
    state: "claimed",
    queue_label: "Care companion follow-up",
    pauses_automation: true,
    automation_resumed_at: null,
    version: 2,
    created_at: "2026-09-17T00:00:00Z",
    updated_at: "2026-09-17T00:00:00Z",
    ...extra,
  } as WireCareHandoff;
}

async function decisionWith(handoff: Record<string, unknown>) {
  const view = decisionView({ handoff } as unknown as Partial<WireDecision>);
  const { fetch } = fetchMock(() => jsonResponse(200, view));
  return makeClient(fetch).evaluate({ conversationId: "conv-1", turnId: "turn-1", channel: "web_chat", audience: "patient", content: DRAFT });
}

describe("a hand-off pauses automation only when it says so", () => {
  it("paused: pauses_automation true and not resumed", async () => {
    const decision = await decisionWith(wireRef({}));
    expect(decision.handoff).toMatchObject({ id: HANDOFF_ID, pausesAutomation: true, automationResumedAt: null });
    expect(isAutomationPaused(decision.handoff)).toBe(true);
  });

  it("owned but not paused: a person owns the item and automation keeps running", async () => {
    const decision = await decisionWith(wireRef({ pauses_automation: false }));
    expect(decision.handoff).toMatchObject({ pausesAutomation: false, automationResumedAt: null });
    expect(isAutomationPaused(decision.handoff)).toBe(false);
  });

  it("resumed: a person released the hold", async () => {
    const decision = await decisionWith(wireRef({ automation_resumed_at: RESUMED_AT, state: "resolved" }));
    expect(decision.handoff).toMatchObject({ pausesAutomation: true, automationResumedAt: RESUMED_AT });
    expect(isAutomationPaused(decision.handoff)).toBe(false);
  });

  it("a server that predates the field reads as paused while not resumed", async () => {
    const legacy = wireRef({});
    delete legacy.pauses_automation;
    const decision = await decisionWith(legacy);
    expect(decision.handoff?.pausesAutomation).toBe(true);
    expect(isAutomationPaused(decision.handoff)).toBe(true);
  });

  it("guard carries the same field", async () => {
    const view = decisionView({ handoff: wireRef({ pauses_automation: false }) } as unknown as Partial<WireDecision>);
    const { fetch } = fetchMock(() => jsonResponse(200, view));
    const result = await makeClient(fetch).guard(() => DRAFT, { conversationId: "conv-1", channel: "web_chat", audience: "patient" });
    expect(result.handoff?.pausesAutomation).toBe(false);
    expect(isAutomationPaused(result.handoff)).toBe(false);
  });

  it("isAutomationPaused reads a wire hand-off row the same way", () => {
    expect(isAutomationPaused(row({}))).toBe(true);
    expect(isAutomationPaused(row({ pauses_automation: false }))).toBe(false);
    expect(isAutomationPaused(row({ automation_resumed_at: RESUMED_AT }))).toBe(false);
    expect(isAutomationPaused(row({ pauses_automation: false, automation_resumed_at: RESUMED_AT }))).toBe(false);
  });

  it("isAutomationPaused reads a HandoffRef by the rule, and no hand-off as not paused", () => {
    const ref: HandoffRef = {
      id: HANDOFF_ID,
      state: "queued",
      version: 1,
      queueLabel: "q",
      assignedTo: null,
      dueAt: null,
      escalationDueAt: null,
      resolvedAt: null,
      automationResumedAt: null,
      pausesAutomation: true,
    };
    expect(isAutomationPaused(ref)).toBe(true);
    expect(isAutomationPaused({ ...ref, pausesAutomation: false })).toBe(false);
    expect(isAutomationPaused({ ...ref, automationResumedAt: RESUMED_AT })).toBe(false);
    expect(isAutomationPaused(null)).toBe(false);
    expect(isAutomationPaused(undefined)).toBe(false);
  });
});

describe("the decision says the hand-off pauses this patient", () => {
  /**
   * A turn held for the pause, as the API answers it: the holding line is
   * owed on every channel, and `show_hold_text` is false.
   */
  const pausedHold = (channel: string, overrides: Record<string, unknown> = {}) =>
    decisionView({
      decision: "hold",
      channel,
      reasons: ["automation_paused"],
      stop_class: "uncertain",
      send_holding_line: true,
      show_hold_text: false,
      automation_paused: true,
      handoff: wireRef({}),
      ...overrides,
    } as unknown as Partial<WireDecision>);
  const ctxFor = (channel: string) => ({ conversationId: "conv-1", turnId: "turn-1", channel, audience: "patient", patientRef: "patient-42" }) as Parameters<ReturnType<typeof makeClient>["guard"]>[1];

  it("maps automation_paused to automationPaused, and absent reads as false", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, pausedHold("web_chat")));
    const decision = await makeClient(fetch).evaluate({ conversationId: "conv-1", turnId: "turn-1", channel: "web_chat", audience: "patient", content: DRAFT });
    expect(decision.automationPaused).toBe(true);
    expect(decision.reasons).toEqual(["automation_paused"]);
    expect(decision.retryable).toBe(false);
    const older = decisionView();
    delete (older as { automation_paused?: unknown }).automation_paused;
    const { fetch: olderFetch } = fetchMock(() => jsonResponse(200, older));
    const fromOlder = await makeClient(olderFetch).evaluate({ conversationId: "conv-1", turnId: "turn-2", channel: "web_chat", audience: "patient", content: DRAFT });
    expect(fromOlder.automationPaused).toBe(false);
  });

  for (const channel of ["web_chat", "app_message", "voice", "sms", "email", "fax"]) {
    it(`a paused hold on ${channel}: the hold message is the holding line, handed over as text`, async () => {
      const { fetch } = fetchMock(() => jsonResponse(200, pausedHold(channel)));
      const result = await makeClient(fetch).guard(() => DRAFT, ctxFor(channel));
      expect(result.held).toBe(true);
      expect(result.reasons).toEqual(["automation_paused"]);
      expect(result.text).toBe(HOLD);
      expect(result.showHoldText).toBe(true);
      expect(result.sendHoldingLine).toBe(true);
      expect(result.automationPaused).toBe(true);
      expect(result.record!.showHoldText).toBe(true);
      expect(result.record!.raw.show_hold_text).toBe(false);
      expect(isAutomationPaused(result.handoff)).toBe(true);
    });
  }

  it("a replayed paused turn shows the same reply again in session, and nothing more on an outbound or unknown channel", async () => {
    for (const [channel, inSession] of [["web_chat", true], ["app_message", true], ["voice", true], ["sms", false], ["email", false], ["fax", false]] as const) {
      const { fetch } = fetchMock(() => jsonResponse(200, pausedHold(channel)));
      const govern = makeClient(fetch);
      const first = await govern.guard(() => DRAFT, ctxFor(channel));
      const replay = await govern.guard(() => DRAFT, ctxFor(channel));
      expect([first.text, first.sendHoldingLine], channel).toEqual([HOLD, true]);
      expect([replay.text, replay.sendHoldingLine, replay.showHoldText], channel).toEqual([inSession ? HOLD : "", false, inSession]);
    }
  });

  it("shows nothing once a reviewer released or rejected the paused hold", async () => {
    for (const review_state of ["released", "rejected"]) {
      for (const channel of ["web_chat", "sms"]) {
        const { fetch } = fetchMock(() => jsonResponse(200, pausedHold(channel, { review_state, send_holding_line: false })));
        const result = await makeClient(fetch).guard(() => DRAFT, ctxFor(channel));
        expect([result.text, result.showHoldText], `${review_state} ${channel}`).toEqual(["", false]);
      }
      // In session with the API's own send_holding_line still true: only the review state can hide it.
      const { fetch } = fetchMock(() => jsonResponse(200, pausedHold("web_chat", { review_state, send_holding_line: true })));
      const result = await makeClient(fetch).guard(() => DRAFT, ctxFor("web_chat"));
      expect([result.text, result.showHoldText], `${review_state} web_chat, send_holding_line true`).toEqual(["", false]);
    }
  });

  it("shows nothing once a later turn superseded the paused hold, where that turn answers", async () => {
    const superseded = outcomeTrail([{ kind: "superseded", source: "supersedes", superseded_by: "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f" }]);
    const { fetch } = fetchMock(() => jsonResponse(200, pausedHold("web_chat", { outcome: superseded })));
    const result = await makeClient(fetch).guard(() => DRAFT, ctxFor("web_chat"));
    expect([result.text, result.showHoldText]).toEqual(["", false]);

    // On sms the hold text is the holding line. `getDecision` arms it whatever the outcome, so the
    // holding line is still on offer here and only the superseded outcome keeps the hold text hidden.
    const sms = fetchMock(() => jsonResponse(200, pausedHold("sms", { outcome: superseded })));
    const decision = await makeClient(sms.fetch).getDecision(DECISION_ID);
    expect([decision.sendHoldingLine, decision.showHoldText]).toEqual([true, false]);
  });

  it("beside a do-not-message stop, a paused hold still shows the hold text in session, and nothing on an outbound channel", async () => {
    for (const [channel, shown] of [["web_chat", true], ["sms", false]] as const) {
      const { fetch } = fetchMock(() => jsonResponse(200, pausedHold(channel, { reasons: ["automation_paused", "opted_out"], send_holding_line: false })));
      const result = await makeClient(fetch).guard(() => DRAFT, ctxFor(channel));
      expect([result.text, result.showHoldText, result.sendHoldingLine], channel).toEqual([shown ? HOLD : "", shown, false]);
    }
  });

  it("an explicit show_hold_text true from the API is read as on any other turn", async () => {
    // Only a channel this version does not know tells the two paths apart: the ordinary rule takes the
    // API's word that the channel is in-session; the pause rule would read it as outbound.
    const view = pausedHold("fax", { reasons: ["automation_paused", "opted_out"], send_holding_line: false, show_hold_text: true });
    const { fetch } = fetchMock(() => jsonResponse(200, view));
    const result = await makeClient(fetch).guard(() => DRAFT, ctxFor("fax"));
    expect([result.text, result.showHoldText, result.sendHoldingLine]).toEqual([HOLD, true, false]);
  });

  it("the reason code marks the pause: a hold with automation_paused true but other reasons keeps the API's answer", async () => {
    // A stopped turn whose retry was accepted: the API keeps send_holding_line and says no hold text.
    const { fetch } = fetchMock(() => jsonResponse(200, pausedHold("web_chat", { reasons: ["clinical_claim", "held_for_review"] })));
    const result = await makeClient(fetch).guard(() => DRAFT, ctxFor("web_chat"));
    expect([result.text, result.showHoldText, result.sendHoldingLine]).toEqual(["", false, true]);
  });

  it("describes the hand-off, not the answer: the turn that opened it is allowed and delivered", async () => {
    const view = decisionView({ automation_paused: true, route_to_human: true, handoff: wireRef({}) } as unknown as Partial<WireDecision>);
    const { fetch } = fetchMock(() => jsonResponse(200, view));
    const result = await makeClient(fetch).guard(() => DRAFT, { conversationId: "conv-1", channel: "sms", audience: "patient", patientRef: "patient-42" });
    expect(result.decision).toBe("allow");
    expect(result.text).toBe(DRAFT);
    expect(result.sendHoldingLine).toBe(false);
    expect(result.automationPaused).toBe(true);
  });
});

describe("the hand-off detail passes the new fields through", () => {
  it("awaiting_reply on the detail, inbound_withheld and outbound_flags on its decisions", async () => {
    const evidence = {
      decision_id: DECISION_ID,
      conversation_id: "conv-1",
      turn_id: "turn-1",
      inbound_flags: [],
      outbound_flags: [{ rule_id: "urgent_instruction.call_911", range: { start: 0, end: 20 } }],
      inbound_withheld: true,
      inbound_content: null,
      created_at: "2026-09-17T00:00:00Z",
    };
    const detail = {
      environment_id: "1e2d3c4b-5a69-4788-9a0b-1c2d3e4f5a6b",
      handoff: row({}),
      subject: { application_id: "5f0e1d2c-3b4a-4968-8776-655443322110", patient_ref_hash: "ab".repeat(32) },
      events: [],
      decisions: [evidence],
      awaiting_reply: true,
    };
    const { fetch } = fetchMock(() => jsonResponse(200, detail));
    const out = await makeClient(fetch).handoffs.get(HANDOFF_ID);
    expect(out.awaiting_reply).toBe(true);
    expect(out.decisions[0]!.inbound_withheld).toBe(true);
    expect(out.decisions[0]!.inbound_content).toBeNull();
    expect(out.decisions[0]!.outbound_flags).toEqual(evidence.outbound_flags);
  });
});

describe("the hand-off list says which items still owe a reply", () => {
  it("maps awaiting_reply to awaitingReply", async () => {
    const other = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const { fetch } = fetchMock(() =>
      jsonResponse(200, {
        environment_id: "1e2d3c4b-5a69-4788-9a0b-1c2d3e4f5a6b",
        items: [row({}), row({ id: other, pauses_automation: false })],
        patient_names: {},
        total: 2,
        awaiting_reply: [other],
      }),
    );
    const list = await makeClient(fetch).handoffs.list();
    expect(list.awaitingReply).toEqual([other]);
    expect(list.items.map((item) => isAutomationPaused(item))).toEqual([true, false]);
  });

  it("reads an absent awaiting_reply as empty", async () => {
    const { fetch } = fetchMock(() => jsonResponse(200, { environment_id: "e", items: [], patient_names: {}, total: 0 }));
    const list = await makeClient(fetch).handoffs.list();
    expect(list.awaitingReply).toEqual([]);
  });
});

describe("the rest of the regenerated contract on hand-off, webhook and decision surfaces", () => {
  it("a decision carries its webhook delivery log", async () => {
    const delivery = { id: "d1", event: "decision.released", subject_version: 0, status: "delivered", attempts: 1, created_at: "2026-09-16T00:00:00Z", decision_id: DECISION_ID };
    const { fetch } = fetchMock(() => jsonResponse(200, decisionView({ webhook_deliveries: [delivery] } as unknown as Partial<WireDecision>)));
    const decision = await makeClient(fetch).getDecision(DECISION_ID);
    expect(decision.webhookDeliveries).toEqual([delivery]);
  });

  it("a hand-off webhook event carries pausesAutomation, absent reading as true", () => {
    const base = { id: "d2", event: "handoff.opened", handoff_id: HANDOFF_ID, state: "queued", version: 1, assigned: false };
    expect(parseEvent({ ...base, pauses_automation: false }, null)).toMatchObject({ type: "handoff.opened", pausesAutomation: false });
    expect(parseEvent({ ...base, pauses_automation: true }, null)).toMatchObject({ pausesAutomation: true });
    expect(parseEvent(base, null)).toMatchObject({ pausesAutomation: true });
  });

  it("a decision webhook event carries the model, its version and the stop class", () => {
    const base = { id: "d1", event: "decision.rejected", decision_id: DECISION_ID };
    expect(parseEvent({ ...base, model: "gpt-4o", model_version: "gpt-4o-2024-08-06", stop_class: "never_sendable" }, null)).toMatchObject({
      type: "decision.rejected",
      model: "gpt-4o",
      modelVersion: "gpt-4o-2024-08-06",
      stopClass: "never_sendable",
    });
    expect(parseEvent({ ...base, stop_class: "something_new" }, null)).toMatchObject({ stopClass: "uncertain", model: null, modelVersion: null });
    expect(parseEvent(base, null)).toMatchObject({ stopClass: null });
  });
});
