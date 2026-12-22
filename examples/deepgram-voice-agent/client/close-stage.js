// Where the call stood when it closed, as the page reports it to the
// service (`stage` in src/close.ts), and the measure of the patient's voice
// it reads. Pure, so the tests read it with no browser.

/** Agent audio still to play, in seconds, below which a close counts as after the reply: about a syllable. */
export const PLAYBACK_TAIL_S = 0.4;
/** Seconds of the patient's voice in one run, its pauses not counted, with no words transcribed yet, below which a started turn is a noise (a cough, a chair), not speech. */
export const NOISE_S = 0.4;
/** The longest pause, in seconds, inside one run of voice: a pause between words. A longer one ends the run. A pause keeps a run together and never counts as voice. */
export const RUN_GAP_S = 0.1;
/** How far before the platform's start of speech a run of voice is measured, in seconds: the event lands after its voice detection and the network, so a sentence starts before it. */
export const LEAD_S = 1;
/** How long after the platform's start of speech the turn is measured, in seconds, unless its end of turn comes first. */
export const MEASURE_S = 2;
/** An end of turn that lands within this many seconds of the start of speech that opened the window is taken for the turn before it, and ignored. */
export const END_AFTER_START_S = 0.1;
/** The level of a microphone frame (RMS, of full scale) above which it carries voice. */
export const VOICE_RMS = 0.02;

/** Whether a frame of 16-bit PCM from the microphone carries voice: its RMS level is above `VOICE_RMS`. */
export function voiced(buffer) {
  const samples = new Int16Array(buffer);
  if (samples.length === 0) return false;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length) / 0x8000 > VOICE_RMS;
}

/**
 * The page's level detector, by frame. It keeps the runs of voice the
 * microphone carried in the last few seconds: frames above `VOICE_RMS`,
 * with pauses of at most `RUN_GAP_S` inside a run. A pause keeps the run
 * together; only the voiced frames count toward its length. Its clock is
 * the audio it has been given, in milliseconds, so frames that reach the
 * page late or together are timed as they were captured.
 *
 * The platform's start of speech only confirms that a turn opened. The
 * turn's voice is the run with the most voice inside its window: from
 * `LEAD_S` before that event to `MEASURE_S` after it, or to the platform's
 * end of turn when that comes first. A second start of speech in the same
 * turn opens a new window and keeps what the turn already measured.
 *
 * The order of the start of speech and the end of the turn before it on a
 * live call is not settled, so an end of turn within `END_AFTER_START_S` of
 * the start that opened the window is taken for the earlier turn and does
 * not close it. That interval is read on the meter's clock, the audio it has
 * been given: an end of turn that reaches the page with no frame given since
 * the start of speech is taken for the earlier turn however long it took to
 * arrive, and the window stays open to `MEASURE_S`.
 */
export class VoiceMeter {
  constructor() {
    /** Milliseconds of microphone audio given so far. */
    this.now = 0;
    /**
     * The runs of voice still in reach of a window, oldest first: each its
     * voiced stretches still in reach, `{ start, end }` in milliseconds,
     * with pauses of at most `RUN_GAP_S` between them.
     */
    this.runs = [];
    /** The turn's window, `{ opened, from, to }` in milliseconds; null until the platform says the patient started speaking. */
    this.window = null;
    /** The voice of the turn's best run inside its window, in milliseconds. */
    this.longestMs = 0;
  }

  /** One microphone frame of `ms` milliseconds, and whether it carries voice (`voiced`). */
  frame(ms, isVoiced) {
    const start = this.now;
    this.now += ms;
    if (isVoiced) {
      const run = this.runs[this.runs.length - 1];
      const stretch = run?.[run.length - 1];
      if (stretch && stretch.end === start) stretch.end = this.now;
      else if (stretch && start - stretch.end <= RUN_GAP_S * 1000) run.push({ start, end: this.now });
      else this.runs.push([{ start, end: this.now }]);
    }
    // A stretch that ended before the earliest window still open is out of
    // reach of every window, even inside a run that has not ended; what a
    // turn measured from it stays in `longestMs`.
    const reach = this.now - (LEAD_S + MEASURE_S) * 1000;
    while (this.runs.length > 0) {
      const oldest = this.runs[0];
      while (oldest.length > 0 && oldest[0].end < reach) oldest.shift();
      if (oldest.length > 0) break;
      this.runs.shift();
    }
    this.measure();
  }

  /** A new turn: nothing of the last one carries over. The runs heard so far stay, for the next start of speech to reach back to. */
  newTurn() {
    this.window = null;
    this.longestMs = 0;
  }

  /** The platform said the patient started speaking (`UserStartedSpeaking`). */
  started() {
    this.window = { opened: this.now, from: this.now - LEAD_S * 1000, to: this.now + MEASURE_S * 1000 };
    this.measure();
  }

  /** The platform said the patient's turn ended (`EndOfTurn`): the window closes here, unless it opened a moment ago. */
  ended() {
    if (this.window === null || this.now - this.window.opened <= END_AFTER_START_S * 1000) return;
    this.measure();
    this.window.to = Math.min(this.window.to, this.now);
  }

  /** The voice of the turn's best run inside its window, in seconds: `voicedS` for `closeStage`. */
  get voicedS() {
    return this.longestMs / 1000;
  }

  measure() {
    if (this.window === null) return;
    const { from } = this.window;
    const to = Math.min(this.window.to, this.now);
    for (const run of this.runs) {
      let voice = 0;
      for (const stretch of run) voice += Math.max(0, Math.min(stretch.end, to) - Math.max(stretch.start, from));
      this.longestMs = Math.max(this.longestMs, voice);
    }
  }
}

/**
 * `agent_speaking` while more than the last syllable of the agent's audio is
 * left to play, or its reply has started and not finished. `patient_turn`
 * when the patient's turn has no finished reply and they said something:
 * words transcribed, or a turn the platform opened with a run of voice
 * around its start that carries at least `NOISE_S` of voice, its pauses not
 * counted (a hang-up mid-sentence, before the end of the turn is
 * transcribed). Else `after_reply`: a cough or a short noise after the
 * goodbye starts a turn with no words and no such run, which leaves nothing
 * pending.
 */
export function closeStage({ remainingS, turn }) {
  if (remainingS > PLAYBACK_TAIL_S || (turn.agentSpoke && !turn.audioDone)) return "agent_speaking";
  const spoke = turn.patientSpoke || (turn.patientStarted && turn.voicedS >= NOISE_S);
  if (spoke && !turn.audioDone) return "patient_turn";
  return "after_reply";
}
