import { describe, expect, it } from "vitest";

import type { CloseReport } from "../src/close";
import {
  CALL_MAX_MS,
  CLOSED_GRACE_MS,
  EARLY_CLOSE_MS,
  EarlyCloses,
  MAX_ATTEMPTS_PER_TURN,
  MAX_EARLY_CLOSES,
  SessionStore,
  StoreFull,
  freshTurnId,
  markGated,
  startAttempt,
  turnRecord,
  type DecisionEntry,
} from "../src/sessions";

describe("the session store", () => {
  it("drops conversations idle longer than a call can last first, never one with a request in flight", () => {
    let now = 1_000_000;
    const store = new SessionStore(2, () => now);
    store.open("a").session.ended = true;
    store.open("b").session.inFlight = 1;
    store.open("c");
    // Over the bound, but nothing has been idle longer than a call can last.
    expect(store.size).toBe(3);
    expect(store.get("a")?.ended).toBe(true);

    now += CALL_MAX_MS + 1;
    store.open("d");
    // "a" (ended, past its window) and "c" go; "b" has a request in flight and stays.
    expect(store.get("a")).toBeUndefined();
    expect(store.get("c")).toBeUndefined();
    expect(store.get("b")).toBeDefined();
    expect(store.get("d")).toBeDefined();
  });

  it("at twice the bound, drops the quiet live conversation idle longest", () => {
    const store = new SessionStore(1, () => 0);
    store.open("live").session.inFlight = 1;
    store.open("idle-1");
    store.open("idle-2");
    expect(store.get("live")).toBeDefined();
    expect(store.get("idle-1")).toBeUndefined();
    expect(store.get("idle-2")).toBeDefined();
  });

  it("at twice the bound, drops the quiet live conversation and keeps the one that ended within its window", () => {
    const store = new SessionStore(1, () => 0);
    store.open("ended").session.ended = true;
    store.open("live");
    store.open("new");
    expect(store.get("live")).toBeUndefined();
    expect(store.get("ended")?.ended).toBe(true);
    expect(store.get("new")).toBeDefined();
  });

  it("at twice the bound, keeps a conversation whose call closed within its grace, and one whose end is still being sent", () => {
    let now = 0;
    const store = new SessionStore(1, () => now);
    store.open("closed").session.end = { reason: "completed", status: "recorded", done: Promise.resolve(), doneAt: 0 };
    store.open("live");
    store.open("new");
    // The quiet live one goes; the closed one stays, so a late request for it still finds the end and is never decided.
    expect(store.get("live")).toBeUndefined();
    expect(store.get("closed")?.end?.reason).toBe("completed");
    // Under more pressure the next quiet live one goes, and with nothing else to drop a new one is refused: never the closed one.
    store.open("another");
    expect(store.get("new")).toBeUndefined();
    expect(store.get("closed")).toBeDefined();
    store.get("another")!.inFlight = 1;
    expect(() => store.open("one-more")).toThrow(StoreFull);
    expect(store.get("closed")).toBeDefined();
    // An end whose answer has not come back has no grace started yet: it stays however long that takes.
    store.get("another")!.inFlight = 0;
    store.get("another")!.end = { reason: "abandoned", status: "sending", done: new Promise(() => {}), doneAt: null };
    now += CLOSED_GRACE_MS;
    expect(() => store.open("one-more")).toThrow(StoreFull);
    // Past its grace, the closed one can go, well inside the longest a call can last; the one still sending stays.
    now += 1;
    expect(store.open("later").created).toBe(true);
    expect(store.get("closed")).toBeUndefined();
    expect(store.get("another")).toBeDefined();
    // With the new one busy, the one still sending is all that could go, and it does not: a new conversation is refused.
    store.get("later")!.inFlight = 1;
    now += CLOSED_GRACE_MS * 10;
    expect(() => store.open("one-more")).toThrow(StoreFull);
    expect(store.get("another")?.end?.status).toBe("sending");
  });

  it("twice the bound of calls that closed inside the window: each can go once its grace is over, so a new conversation is not refused for them", () => {
    let now = 0;
    const store = new SessionStore(2, () => now);
    for (const id of ["c1", "c2", "c3", "c4"]) {
      store.open(id).session.end = { reason: "completed", status: "recorded", done: Promise.resolve(), doneAt: now };
      now += 1000;
    }
    // Every one closed within its grace: no room.
    expect(() => store.open("new")).toThrow(StoreFull);
    // A minute after the first end settled, it goes and the new call gets its place, far inside CALL_MAX_MS.
    now = CLOSED_GRACE_MS + 1;
    expect(now).toBeLessThan(CALL_MAX_MS);
    expect(store.open("new").created).toBe(true);
    expect(store.get("c1")).toBeUndefined();
    expect(["c2", "c3", "c4"].every((id) => store.get(id) !== undefined)).toBe(true);
  });

  it("keeps a conversation that ended and closed for its whole window: the grace is for a close alone", () => {
    let now = 0;
    const store = new SessionStore(1, () => now);
    const ended = store.open("ended-and-closed").session;
    ended.ended = true;
    ended.endedBy = "emergency";
    ended.end = { reason: "handed_off", status: "recorded", done: Promise.resolve(), doneAt: 0 };
    store.open("live");
    now += CLOSED_GRACE_MS + 1;
    store.open("new");
    expect(store.get("live")).toBeUndefined();
    expect(store.get("ended-and-closed")).toBeDefined();
    store.get("new")!.inFlight = 1;
    expect(() => store.open("one-more")).toThrow(StoreFull);
    expect(store.get("ended-and-closed")).toBeDefined();
  });

  it("never drops a conversation that ended within its window, or one with reports still running; refuses a new one instead", () => {
    let now = 0;
    const store = new SessionStore(1, () => now);
    store.open("ended").session.ended = true;
    store.open("settling").session.settling = 1;
    expect(() => store.open("new")).toThrow(StoreFull);
    expect(store.get("ended")?.ended).toBe(true);
    expect(store.get("settling")).toBeDefined();

    now += CALL_MAX_MS + 1;
    // The ended call is past its window now; the one with reports running still stays.
    expect(store.open("new").created).toBe(true);
    expect(store.get("ended")).toBeUndefined();
    expect(store.get("settling")).toBeDefined();
  });

  it("past the per-turn bound drops only settled attempts; one in flight, or holding a decision being named, stays and the record grows", () => {
    const session = new SessionStore(10).open("conv").session;
    const record = turnRecord(session, 2, "conv:2");
    const over: { attempts: number; inFlight: number }[] = [];
    const start = (turnId: string) => startAttempt(record, { turnId, earlierLines: 0, patientRef: undefined }, (counts) => over.push(counts));
    const inFlight = Array.from({ length: MAX_ATTEMPTS_PER_TURN }, (_, i) => {
      const attempt = start(`conv:2:${i}`);
      attempt.inFlight = 1;
      return attempt;
    });
    expect(over).toEqual([]);
    // Every older attempt has a gate call in flight: nothing is dropped, and the record says it grew.
    const extra = start("conv:2:x");
    extra.inFlight = 1;
    expect(record.attempts).toHaveLength(MAX_ATTEMPTS_PER_TURN + 1);
    expect(over).toEqual([{ attempts: MAX_ATTEMPTS_PER_TURN + 1, inFlight: MAX_ATTEMPTS_PER_TURN }]);

    // The oldest has landed but its decision is being named by an evaluation not yet answered; the next one has settled.
    const named: DecisionEntry = { decisionId: "d-0", attempt: 1, turnId: "conv:2:0", decision: "allow", mode: "enforce", inReview: false, supersededBy: null, supersededVia: null, naming: "conv:2:y#1", unnamable: false };
    inFlight[0]!.inFlight = 0;
    inFlight[0]!.decisions.push(named);
    inFlight[1]!.inFlight = 0;
    start("conv:2:z").inFlight = 1;
    // Only the settled one goes; the record stays one over its bound rather than drop the held one.
    expect(record.attempts).not.toContain(inFlight[1]);
    expect(record.attempts).toContain(inFlight[0]);
    expect(record.attempts).toHaveLength(MAX_ATTEMPTS_PER_TURN + 1);
    expect(over).toHaveLength(2);

    // Once everything has settled, the next attempt brings the record back to its bound.
    for (const attempt of record.attempts) attempt.inFlight = 0;
    named.naming = null;
    start("conv:2:w");
    expect(record.attempts).toHaveLength(MAX_ATTEMPTS_PER_TURN);
    expect(record.attempts).not.toContain(inFlight[0]);
  });

  it("gives a turn whose id has already been to the gate a new id", () => {
    const session = new SessionStore(10).open("conv").session;
    expect(freshTurnId(session, "conv:2:abc")).toBe("conv:2:abc");
    markGated(session, "conv:2:abc");
    expect(freshTurnId(session, "conv:2:abc")).toBe("conv:2:abc:a2");
    markGated(session, "conv:2:abc:a2");
    expect(freshTurnId(session, "conv:2:abc")).toBe("conv:2:abc:a3");
  });
});

describe("the closes kept from before a conversation had a session", () => {
  const afterReply: CloseReport = { close: "normal", stage: "after_reply", code: null };
  const patientTurn: CloseReport = { close: "normal", stage: "patient_turn", code: null };

  it("keeps the first close for a conversation, with the reason its facts read and its time; a later one changes nothing; take answers it once", () => {
    const closes = new EarlyCloses();
    expect(closes.remember("a", afterReply, false, 1_000)).toMatchObject({ report: afterReply, requestPending: false, reason: "completed", at: new Date(1_000) });
    expect(closes.remember("a", patientTurn, false, 2_000)).toMatchObject({ report: afterReply, reason: "completed", at: new Date(1_000) });
    // A request arriving when the close landed reads as pending.
    expect(closes.remember("b", afterReply, true, 2_000)).toMatchObject({ requestPending: true, reason: "abandoned" });
    expect(closes.remember("c", { close: "error", stage: "after_reply", code: "ws_1006" }, false, 2_000).reason).toBe("error");
    expect(closes.take("a", 3_000)?.report).toEqual(afterReply);
    expect(closes.take("a", 3_000)).toBeUndefined();
    expect(closes.take("never-closed", 3_000)).toBeUndefined();
  });

  it("forgets a close EARLY_CLOSE_MS after it landed, and only the ones that old", () => {
    const closes = new EarlyCloses();
    closes.remember("old", afterReply, false, 0);
    closes.remember("newer", afterReply, false, 30_000);
    expect(closes.take("old", EARLY_CLOSE_MS - 1)).toBeDefined();
    closes.remember("old-again", afterReply, false, EARLY_CLOSE_MS);
    // At EARLY_CLOSE_MS after "newer" landed it is gone; "old-again", kept later, stays.
    expect(closes.take("newer", 30_000 + EARLY_CLOSE_MS)).toBeUndefined();
    expect(closes.size).toBe(1);
    expect(closes.take("old-again", 30_000 + EARLY_CLOSE_MS)).toBeDefined();
    // A second close after the first expired is kept as a first.
    closes.remember("d", afterReply, false, 0);
    expect(closes.remember("d", patientTurn, false, EARLY_CLOSE_MS).report).toEqual(patientTurn);
  });

  it("keeps at most MAX_EARLY_CLOSES, the oldest going first", () => {
    const closes = new EarlyCloses();
    for (let i = 0; i <= MAX_EARLY_CLOSES; i++) closes.remember(`c${i}`, afterReply, false, 0);
    expect(closes.size).toBe(MAX_EARLY_CLOSES);
    expect(closes.take("c0", 0)).toBeUndefined();
    expect(closes.take("c1", 0)).toBeDefined();
    expect(closes.take(`c${MAX_EARLY_CLOSES}`, 0)).toBeDefined();
  });
});
