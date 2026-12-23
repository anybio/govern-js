// The close report and the one mapping from it to the end reason the
// service records. No network: the service's use of it is in
// service.test.ts.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { ConversationEndReason } from "@anybio/govern";
import { describe, expect, expectTypeOf, it } from "vitest";

import { closeStage, END_AFTER_START_S, LEAD_S, MEASURE_S, NOISE_S, PLAYBACK_TAIL_S, RUN_GAP_S, VOICE_RMS, VoiceMeter, voiced } from "../client/close-stage.js";
import { EXAMPLE_ROOT } from "../scripts/paths";

import {
  BadCloseReport,
  CLOSE_KINDS,
  CLOSE_STAGES,
  END_REASON_RULES,
  endDetail,
  endReasonFor,
  parseCloseReport,
  type CloseReport,
  type EndFacts,
  type EndReason,
} from "../src/close";

const report = (close: CloseReport["close"], stage: CloseReport["stage"], code: string | null = null): CloseReport => ({ close, stage, code });
const facts = (overrides: Partial<EndFacts> & { report: CloseReport }): EndFacts => ({ endedBy: null, paused: false, requestPending: false, ...overrides });

describe("the end reason, from the close and what the service knows", () => {
  // The table the README states, row by row, overlaps included.
  const table: [string, EndFacts, EndReason][] = [
    ["a normal close after the agent's goodbye", facts({ report: report("normal", "after_reply") }), "completed"],
    ["a close while the patient's turn was pending", facts({ report: report("normal", "patient_turn") }), "abandoned"],
    ["a close the client calls after the reply, while a think request is still being answered", facts({ report: report("normal", "after_reply"), requestPending: true }), "abandoned"],
    ["a hang-up while the agent was still speaking, before its goodbye had played", facts({ report: report("normal", "agent_speaking") }), "abandoned"],
    ["a socket or upstream error", facts({ report: report("error", "after_reply", "ws_1006") }), "error"],
    ["an error while the patient's turn was pending: the failure outranks the stage", facts({ report: report("error", "patient_turn", "FAILED_TO_THINK"), requestPending: true }), "error"],
    ["the session ended as an emergency, then a normal close", facts({ report: report("normal", "after_reply"), endedBy: "emergency" }), "handed_off"],
    ["the session ended as a pause", facts({ report: report("normal", "after_reply"), endedBy: "paused" }), "handed_off"],
    ["a paused turn with the call kept open (PAUSED_ENDS_CALL=0), then a normal close", facts({ report: report("normal", "after_reply"), paused: true }), "handed_off"],
    ["the session ended as an emergency, then a socket error: the hand-off outranks the error", facts({ report: report("error", "agent_speaking", "ws_1011"), endedBy: "emergency" }), "handed_off"],
    ["a paused turn, then a hang-up with the patient's turn pending", facts({ report: report("normal", "patient_turn"), paused: true, requestPending: true }), "handed_off"],
  ];
  for (const [name, given, reason] of table) {
    it(`${name}: ${reason}`, () => {
      expect(endReasonFor(given)).toBe(reason);
    });
  }

  it("every combination of facts is named by the first rule that holds, and the rules cover them all", () => {
    for (const close of CLOSE_KINDS) {
      for (const stage of CLOSE_STAGES) {
        for (const endedBy of [null, "emergency", "paused"] as const) {
          for (const paused of [false, true]) {
            for (const requestPending of [false, true]) {
              const given: EndFacts = { endedBy, paused, requestPending, report: report(close, stage) };
              const first = END_REASON_RULES.find((rule) => rule.holds(given));
              expect(first, JSON.stringify(given)).toBeDefined();
              expect(endReasonFor(given)).toBe(first!.reason);
            }
          }
        }
      }
    }
    expect(END_REASON_RULES.map((rule) => rule.reason)).toEqual(["handed_off", "error", "abandoned", "abandoned", "completed"]);
  });

  it("is the README's table, row for row and word for word", () => {
    const readme = readFileSync(resolve(EXAMPLE_ROOT, "README.md"), "utf8");
    const section = readme.slice(readme.indexOf("| What happened | The end reason |"));
    const lines = section.split("\n").slice(2);
    const rows = lines
      .slice(0, lines.findIndex((line) => !line.startsWith("|")))
      .map((line) => line.split("|").slice(1, 3).map((cell) => cell.trim().replace(/`/g, "")));
    const sentence = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
    expect(rows.map(([when, reason]) => ({ when: sentence(when!), reason }))).toEqual(END_REASON_RULES.map(({ when, reason }) => ({ when, reason })));
  });

  it("is the SDK's reason type", () => {
    expectTypeOf<EndReason>().toEqualTypeOf<ConversationEndReason>();
  });

  it("the detail is the facts as codes: bounded, and never anything said", () => {
    expect(endDetail(facts({ report: report("normal", "after_reply") }))).toBe("close=normal stage=after_reply");
    expect(endDetail(facts({ report: report("error", "patient_turn", "FAILED_TO_THINK"), endedBy: "emergency", requestPending: true }))).toBe(
      "close=error stage=patient_turn code=FAILED_TO_THINK ended_by=emergency request_pending",
    );
    expect(endDetail(facts({ report: report("normal", "after_reply"), paused: true }))).toBe("close=normal stage=after_reply paused");
    const longest = endDetail(facts({ report: report("error", "agent_speaking", "x".repeat(64)), endedBy: "emergency", requestPending: true }));
    expect([...longest].length).toBeLessThanOrEqual(200);
  });
});

describe("where the call page says the call stood when it closed", () => {
  type Turn = { patientStarted: boolean; voicedS: number; patientSpoke: boolean; agentSpoke: boolean; audioDone: boolean };
  const turn = (fields: Partial<Turn> = {}): Turn => ({ patientStarted: false, voicedS: 0, patientSpoke: false, agentSpoke: false, audioDone: false, ...fields });

  it("after the goodbye has played: after_reply, also when a noise after it opened a turn with no words", () => {
    // The goodbye's turn, done.
    expect(closeStage({ remainingS: 0, turn: turn({ patientStarted: true, patientSpoke: true, agentSpoke: true, audioDone: true }) })).toBe("after_reply");
    // A cough after the goodbye: the platform starts a turn, a moment of voice, no words.
    expect(closeStage({ remainingS: 0, turn: turn({ patientStarted: true, voicedS: 0.2 }) })).toBe("after_reply");
    expect(closeStage({ remainingS: 0, turn: turn() })).toBe("after_reply");
    // The click lands during the last syllable of the goodbye.
    expect(closeStage({ remainingS: PLAYBACK_TAIL_S - 0.1, turn: turn({ patientStarted: true, patientSpoke: true, agentSpoke: true, audioDone: true }) })).toBe("after_reply");
  });

  it("the patient's words with no reply finished: patient_turn", () => {
    expect(closeStage({ remainingS: 0, turn: turn({ patientStarted: true, voicedS: 2, patientSpoke: true }) })).toBe("patient_turn");
  });

  it("started speaking with no transcript yet, voicing longer than a noise: patient_turn (a hang-up mid-sentence)", () => {
    expect(closeStage({ remainingS: 0, turn: turn({ patientStarted: true, voicedS: NOISE_S + 0.6 }) })).toBe("patient_turn");
    expect(closeStage({ remainingS: 0, turn: turn({ patientStarted: true, voicedS: NOISE_S }) })).toBe("patient_turn");
  });

  it("the agent's reply still playing, or still arriving: agent_speaking", () => {
    expect(closeStage({ remainingS: PLAYBACK_TAIL_S + 0.5, turn: turn({ patientStarted: true, patientSpoke: true, agentSpoke: true, audioDone: true }) })).toBe("agent_speaking");
    expect(closeStage({ remainingS: 0, turn: turn({ patientStarted: true, patientSpoke: true, agentSpoke: true }) })).toBe("agent_speaking");
  });

  it("reads voice from a microphone frame by its level: silence and a hiss are not voice, speech is", () => {
    const frame = (amplitude: number) => new Int16Array(480).map((_, i) => Math.round(amplitude * 0x7fff * Math.sin(i / 3))).buffer;
    expect(voiced(frame(0))).toBe(false);
    expect(voiced(frame(VOICE_RMS / 2))).toBe(false);
    expect(voiced(frame(0.3))).toBe(true);
    expect(voiced(new ArrayBuffer(0))).toBe(false);
  });
});

describe("the page's measure of the patient's voice, around the platform's start of speech", () => {
  // The page's frames: 20 ms of 16-bit PCM at 24 kHz, read by their level as the page reads them.
  const FRAME_MS = 20;
  const pcm = (amplitude: number) => new Int16Array(480).map((_, i) => Math.round(amplitude * 0x7fff * Math.sin(i / 3))).buffer;
  const SOUND = pcm(0.3);
  const SILENCE = pcm(0);
  type Step = { sound: number } | { silence: number } | "started" | "ended";
  const sound = (ms: number): Step => ({ sound: ms });
  const silence = (ms: number): Step => ({ silence: ms });

  /** A meter given these frames and the platform's events, in order. */
  function hear(...steps: Step[]): VoiceMeter {
    const meter = new VoiceMeter();
    for (const step of steps) {
      if (step === "started") meter.started();
      else if (step === "ended") meter.ended();
      else {
        const [buffer, ms] = "sound" in step ? [SOUND, step.sound] : [SILENCE, step.silence];
        for (let at = 0; at < ms; at += FRAME_MS) meter.frame(FRAME_MS, voiced(buffer));
      }
    }
    return meter;
  }

  /** Where the call stands when the patient hangs up after these: a turn the platform opened, no words transcribed, no reply. */
  const stageAfter = (meter: VoiceMeter) =>
    closeStage({ remainingS: 0, turn: { patientStarted: true, voicedS: meter.voicedS, patientSpoke: false, agentSpoke: false, audioDone: false } });

  it("a cough after the goodbye, then other sounds in the room in short bursts, and a long one after the window: after_reply", () => {
    // The cough alone.
    expect(stageAfter(hear(silence(500), sound(200), "started", silence(2000)))).toBe("after_reply");
    // Then a second cough, a line from a television and another voice: 0.7 s of sound after the start of speech, none of it a run of NOISE_S.
    const room = hear(silence(500), sound(200), "started", silence(200), sound(200), silence(160), sound(300), silence(120), sound(200));
    expect(room.voicedS).toBeCloseTo(0.3, 9);
    expect(stageAfter(room)).toBe("after_reply");
    // A long sound that starts more than MEASURE_S after the start of speech is not measured.
    const late = hear(silence(500), sound(200), "started", silence(MEASURE_S * 1000 + 100), sound(1500));
    expect(late.voicedS).toBeCloseTo(0.2, 9);
    expect(stageAfter(late)).toBe("after_reply");
  });

  it("a sentence of 0.5 s with a pause between words of up to RUN_GAP_S, then a hang-up: patient_turn on its 0.4 s of voice; a longer pause splits it into two noises", () => {
    const gap = RUN_GAP_S * 1000;
    // The pause keeps the run together and does not count as voice.
    const sentence = hear(silence(500), sound(60), "started", sound(140), silence(gap), sound(200));
    expect(sentence.voicedS).toBeCloseTo(0.4, 9);
    expect(stageAfter(sentence)).toBe("patient_turn");
    const split = hear(silence(500), sound(60), "started", sound(140), silence(gap + FRAME_MS), sound(200));
    expect(split.voicedS).toBeCloseTo(0.2, 9);
    expect(stageAfter(split)).toBe("after_reply");
  });

  it("a double cough, or a few clicks, with pauses inside RUN_GAP_S: one run, but only its voiced frames count, so after_reply", () => {
    const gap = RUN_GAP_S * 1000;
    // 160 ms, a 100 ms pause, 160 ms: 0.42 s from end to end, 0.32 s of sound.
    const doubleCough = hear(silence(500), sound(160), "started", silence(gap), sound(160), silence(500));
    expect(doubleCough.voicedS).toBeCloseTo(0.32, 9);
    expect(stageAfter(doubleCough)).toBe("after_reply");
    // Five 20 ms clicks 100 ms apart: 0.5 s from end to end, 0.1 s of sound.
    const clicks = hear("started", ...Array.from({ length: 5 }, (_, i) => [sound(FRAME_MS), silence(i < 4 ? gap : 0)]).flat());
    expect(clicks.voicedS).toBeCloseTo(0.1, 9);
    expect(stageAfter(clicks)).toBe("after_reply");
  });

  it("a sentence of 0.6 s that started before the platform's start of speech: patient_turn, measured from its first frame", () => {
    // 0.2 s of it come after the event, which lands after the platform's voice detection.
    const sentence = hear(silence(300), sound(400), "started", sound(200), silence(300));
    expect(sentence.voicedS).toBeCloseTo(0.6, 9);
    expect(stageAfter(sentence)).toBe("patient_turn");
    // All of it before an event that came late: within LEAD_S, it still counts.
    expect(stageAfter(hear(silence(300), sound(600), silence(300), "started"))).toBe("patient_turn");
    // A sound that ended more than LEAD_S before the event is not part of the turn.
    expect(hear(sound(600), silence(LEAD_S * 1000 + 100), "started").voicedS).toBe(0);
  });

  it("a run exactly NOISE_S long is speech; one frame less is a noise", () => {
    expect(stageAfter(hear("started", sound(NOISE_S * 1000), silence(500)))).toBe("patient_turn");
    expect(stageAfter(hear("started", sound(NOISE_S * 1000 - FRAME_MS), silence(500)))).toBe("after_reply");
  });

  it("stops measuring at the platform's end of turn, or MEASURE_S after its start of speech", () => {
    const ended = hear("started", sound(200), "ended", sound(1000));
    expect(ended.voicedS).toBeCloseTo(0.2, 9);
    expect(stageAfter(ended)).toBe("after_reply");
    // A sound that starts just before the window closes is measured up to the close.
    expect(hear("started", silence(MEASURE_S * 1000 - 100), sound(1000)).voicedS).toBeCloseTo(0.1, 9);
  });

  it("keeps only what a window can reach: a run that never breaks, over 10 s, holds a bounded number of stretches and the turn keeps what it measured", () => {
    // Sound flickering around the threshold: 20 ms on, 20 ms off, one run for the whole time.
    const flicker = Array.from({ length: 250 }, () => [sound(FRAME_MS), silence(FRAME_MS)]).flat();
    const meter = hear("started", ...flicker);
    const runs = (meter as unknown as { runs: unknown[][] }).runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]!.length).toBeLessThanOrEqual(((LEAD_S + MEASURE_S) * 1000) / (2 * FRAME_MS) + 1);
    // The window's 2 s after the start of speech held 1 s of sound.
    expect(meter.voicedS).toBeCloseTo(1, 9);
  });

  it("a run that never breaks, from LEAD_S before the start of speech to past MEASURE_S after it: its whole window is measured, the look-back included", () => {
    // 20 ms on, 20 ms off: one run, half of it sound. LEAD_S of it before the event, MEASURE_S after it, and a second more.
    const flicker = (ms: number) => Array.from({ length: ms / (2 * FRAME_MS) }, () => [sound(FRAME_MS), silence(FRAME_MS)]).flat();
    const meter = hear(...flicker(LEAD_S * 1000), "started", ...flicker(MEASURE_S * 1000 + 1000));
    // The window's 3 s held 1.5 s of sound; nothing it reached was dropped before the window closed.
    expect(meter.voicedS).toBeCloseTo(1.5, 9);
  });

  it("an end of turn within END_AFTER_START_S of the start of speech is taken for the turn before it, and leaves the window open", () => {
    const soon = END_AFTER_START_S * 1000;
    const stale = hear(silence(200), "started", silence(soon), "ended", sound(500));
    expect(stale.voicedS).toBeCloseTo(0.5, 9);
    expect(stageAfter(stale)).toBe("patient_turn");
    // Any later, it closes the window.
    expect(hear(silence(200), "started", silence(soon + FRAME_MS), "ended", sound(500)).voicedS).toBe(0);
  });

  it("a second start of speech in the turn opens a new window and keeps what the turn measured; a new turn starts from nothing and reaches back to the runs before it", () => {
    const meter = hear("started", sound(500), silence(MEASURE_S * 1000 + 500), "started", silence(100));
    expect(meter.voicedS).toBeCloseTo(0.5, 9);
    meter.newTurn();
    expect(meter.voicedS).toBe(0);
    // Nothing is measured until the platform opens a turn; then the run just before it counts.
    meter.frame(FRAME_MS, false);
    for (let i = 0; i < 25; i++) meter.frame(FRAME_MS, true);
    expect(meter.voicedS).toBe(0);
    meter.started();
    expect(meter.voicedS).toBeCloseTo(0.5, 9);
  });
});

describe("the close report", () => {
  it("reads close, stage and an optional code", () => {
    expect(parseCloseReport({ close: "normal", stage: "after_reply" })).toEqual({ close: "normal", stage: "after_reply", code: null });
    expect(parseCloseReport({ close: "error", stage: "patient_turn", code: "FAILED_TO_THINK" })).toEqual({ close: "error", stage: "patient_turn", code: "FAILED_TO_THINK" });
    expect(parseCloseReport({ close: "normal", stage: "agent_speaking", code: null, extra: "ignored" })).toEqual({ close: "normal", stage: "agent_speaking", code: null });
  });

  it("refuses anything else, naming the field and never echoing the value", () => {
    const refused: unknown[] = [
      null,
      "normal",
      [],
      {},
      { close: "hung_up", stage: "after_reply" },
      { close: "normal", stage: "goodbye" },
      { close: "normal" },
      { close: "error", stage: "after_reply", code: 1006 },
      { close: "error", stage: "after_reply", code: "" },
      { close: "error", stage: "after_reply", code: "my chest hurts" },
      { close: "error", stage: "after_reply", code: "x".repeat(65) },
    ];
    for (const body of refused) {
      let caught: unknown;
      try {
        parseCloseReport(body);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(body)).toBeInstanceOf(BadCloseReport);
      expect((caught as Error).message).not.toContain("chest");
    }
  });
});
