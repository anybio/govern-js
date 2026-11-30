import { describe, expect, expectTypeOf, it } from "vitest";

import type { Decision, GuardResult, Handoff, HandoffDetail, HandoffList, OutboundFlag, WireCareHandoff, WireDecision, WireHandoffDetail, WireHandoffList, WireInboundFlag, WireOutboundFlag } from "../src/index";
import { decisionView, olderServer } from "./helpers";

/**
 * The fields the API document requires that a server predating them omits
 * are optional in the exported types, so a caller's code must handle their
 * absence to compile. These checks run in `pnpm typecheck`; the runtime
 * assertions only keep the fixtures honest.
 */

/** A hand-off row as a server that predates `kind` sends it. */
const olderRow = {
  id: "3c2b1a09-8f7e-4d6c-9b5a-493827160514",
  organization_id: 1,
  environment_id: "5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d",
  reason: "red_flag",
  state: "queued",
  queue_label: "care-team",
  pauses_automation: true,
  version: 1,
  created_at: "2026-09-16T00:00:00Z",
  updated_at: "2026-09-16T00:00:00Z",
};

describe("the hand-off types accept a row without kind", () => {
  it("Handoff and WireCareHandoff: kind is optional, and providing it still compiles", () => {
    const older: Handoff = olderRow;
    const current: Handoff = { ...olderRow, kind: "general" };
    const wire: WireCareHandoff = olderRow;
    expectTypeOf<Handoff["kind"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<WireCareHandoff>().toEqualTypeOf<Handoff>();
    // @ts-expect-error kind may be absent, so it must be checked before use
    const unchecked = (row: Handoff): string => row.kind.toUpperCase();
    const checked = (row: Handoff): string => row.kind?.toUpperCase() ?? "UNKNOWN";
    expect([checked(older), checked(current), wire.kind]).toEqual(["UNKNOWN", "GENERAL", undefined]);
    expect(() => unchecked(older)).toThrow(TypeError);
  });

  it("the hand-off detail and the list carry the same row type", () => {
    const detail: HandoffDetail = {
      environment_id: olderRow.environment_id,
      handoff: olderRow,
      events: [],
      subject: { application_id: "00000000-0000-4000-8000-00000000a991", patient_ref_hash: "0".repeat(64) },
      decisions: [],
    };
    const list: WireHandoffList = { environment_id: olderRow.environment_id, items: [olderRow], total: 1, patient_names: {}, awaiting_reply: [] };
    expectTypeOf<WireHandoffDetail["handoff"]>().toEqualTypeOf<Handoff>();
    expectTypeOf<WireHandoffList["items"]>().toEqualTypeOf<Handoff[]>();
    expectTypeOf<HandoffList["items"]>().toEqualTypeOf<Handoff[]>();
    expectTypeOf<HandoffList["raw"]>().toEqualTypeOf<WireHandoffList>();
    expect([detail.handoff.kind, list.items[0]?.kind]).toEqual([undefined, undefined]);
  });

  it("awaiting_reply on the detail, and inbound_withheld and outbound_flags on its decisions, are optional", () => {
    const olderEvidence = {
      decision_id: "0b7c8f1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f",
      conversation_id: "conv-1",
      turn_id: "turn-1",
      inbound_flags: [],
      created_at: "2026-09-16T00:00:00Z",
    };
    const older: HandoffDetail = {
      environment_id: olderRow.environment_id,
      handoff: olderRow,
      events: [],
      subject: { application_id: "00000000-0000-4000-8000-00000000a991", patient_ref_hash: "0".repeat(64) },
      decisions: [olderEvidence],
    };
    const current: HandoffDetail = { ...older, awaiting_reply: false, decisions: [{ ...olderEvidence, inbound_withheld: false, outbound_flags: [] }] };
    expectTypeOf<WireHandoffDetail["awaiting_reply"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<WireHandoffDetail["decisions"][number]["inbound_withheld"]>().toEqualTypeOf<boolean | undefined>();
    expect([older.awaiting_reply, older.decisions[0]?.inbound_withheld, current.awaiting_reply]).toEqual([undefined, undefined, false]);
  });

  it("the flags on its decisions are typed: rule id and range outbound, rule id and category inbound", () => {
    const detail: HandoffDetail = {
      environment_id: olderRow.environment_id,
      handoff: olderRow,
      events: [],
      subject: { application_id: "00000000-0000-4000-8000-00000000a991", patient_ref_hash: "0".repeat(64) },
      awaiting_reply: true,
      decisions: [
        {
          decision_id: "0b7c8f1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f",
          conversation_id: "conv-1",
          turn_id: "turn-1",
          inbound_flags: [{ rule_id: "cardiac.chest_pain", category: "cardiac" }],
          outbound_flags: [{ rule_id: "urgent_instruction.call_911", range: { start: 0, end: 20 } }],
          inbound_withheld: false,
          created_at: "2026-09-16T00:00:00Z",
        },
      ],
    };
    expectTypeOf<WireHandoffDetail["decisions"][number]["outbound_flags"]>().toEqualTypeOf<WireOutboundFlag[] | undefined>();
    expectTypeOf<WireHandoffDetail["decisions"][number]["inbound_flags"]>().toEqualTypeOf<WireInboundFlag[]>();
    expectTypeOf<HandoffDetail["decisions"][number]["inbound_flags"]>().toEqualTypeOf<WireInboundFlag[]>();
    expectTypeOf<HandoffDetail["decisions"][number]["outbound_flags"]>().toEqualTypeOf<WireOutboundFlag[] | undefined>();
    const evidence = detail.decisions[0];
    const outbound = evidence?.outbound_flags?.[0];
    const inbound = evidence?.inbound_flags[0];
    expect([outbound?.rule_id, outbound?.range.start, outbound?.range.end]).toEqual(["urgent_instruction.call_911", 0, 20]);
    expect([inbound?.rule_id, inbound?.category]).toEqual(["cardiac.chest_pain", "cardiac"]);
    const misshapen: HandoffDetail = {
      ...detail,
      // @ts-expect-error an outbound flag is { rule_id, range }, not the mapped camelCase shape
      decisions: [{ ...detail.decisions[0]!, outbound_flags: [{ ruleId: "urgent_instruction.call_911", range: { start: 0, end: 20 } }] }],
    };
    expect(misshapen.decisions).toHaveLength(1);
  });
});

describe("a Decision or GuardResult built by the caller compiles without the two new fields", () => {
  it("outboundFlags and automationPaused are optional on both", () => {
    const decision: Decision = {
      id: null,
      status: "not_evaluated",
      decision: "allow",
      mode: "off",
      channel: "web_chat",
      audience: "patient",
      conversationId: "conv-1",
      turnId: "turn-1",
      wouldHave: null,
      policy: null,
      reasons: [],
      rationale: null,
      detectedClaims: [],
      disclosureRequired: false,
      reviewUrl: null,
      reviewState: null,
      deliverableContent: null,
      releasedContent: null,
      stopClass: null,
      sendHoldingLine: false,
      showHoldText: false,
      retryable: false,
      retryOf: null,
      model: null,
      modelVersion: null,
      createdAt: null,
      decidedAt: null,
      reviewedAt: null,
      outcome: null,
      routeToHuman: false,
      wouldHaveRouted: false,
      inboundFlags: [],
      handoff: null,
      webhookDeliveries: [],
      unknownDecision: null,
      accepted: false,
      degraded: false,
      raw: decisionView(),
    };
    const result: GuardResult = {
      text: "",
      decisionId: null,
      decision: "allow",
      mode: "off",
      degraded: false,
      reasons: [],
      held: false,
      sendHoldingLine: false,
      showHoldText: false,
      stopClass: null,
      routeToHuman: false,
      handoff: null,
      inboundFlags: [],
      record: null,
    };
    expectTypeOf<Decision["outboundFlags"]>().toEqualTypeOf<OutboundFlag[] | undefined>();
    expectTypeOf<GuardResult["automationPaused"]>().toEqualTypeOf<boolean | undefined>();
    expect([decision.outboundFlags, decision.automationPaused, result.outboundFlags, result.automationPaused]).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe("the decision view type accepts a view without the fields an older server omits", () => {
  it("outbound_flags and automation_paused are optional, and the mapped flag is camelCase", () => {
    const { outbound_flags: _flags, automation_paused: _paused, ...older } = decisionView();
    const view: WireDecision = older;
    expectTypeOf<WireDecision["automation_paused"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<WireDecision["outbound_flags"]>().toEqualTypeOf<WireOutboundFlag[] | undefined>();
    expectTypeOf<OutboundFlag>().toEqualTypeOf<{ ruleId: string; range: { start: number; end: number } }>();
    expect([view.outbound_flags, view.automation_paused]).toEqual([undefined, undefined]);
  });

  it("flagged, matches, show_hold_text, retryable and supersedes are optional, and providing them still compiles", () => {
    const { flagged: _flagged, matches: _matches, ...withoutFlags } = olderServer(decisionView());
    const older: WireDecision = withoutFlags;
    const current: WireDecision = decisionView({ flagged: true, matches: [], show_hold_text: false, retryable: false, supersedes: [] });
    expectTypeOf<WireDecision["flagged"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<WireDecision["show_hold_text"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<WireDecision["retryable"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<WireDecision["supersedes"]>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<NonNullable<WireDecision["matches"]>>().toBeArray();
    // @ts-expect-error matches may be absent, so it must be checked before use
    const unchecked = (view: WireDecision): number => view.matches.length;
    const checked = (view: WireDecision): number => view.matches?.length ?? 0;
    expect([checked(older), checked(current)]).toEqual([0, 0]);
    expect(() => unchecked(older)).toThrow(TypeError);
    expect([older.flagged, older.show_hold_text, older.retryable, older.supersedes]).toEqual([undefined, undefined, undefined, undefined]);
  });
});
