// Types for close-stage.js, which the page loads as it is and the tests import.

export declare const PLAYBACK_TAIL_S: number;
export declare const NOISE_S: number;
export declare const RUN_GAP_S: number;
export declare const LEAD_S: number;
export declare const MEASURE_S: number;
export declare const END_AFTER_START_S: number;
export declare const VOICE_RMS: number;

export declare function voiced(buffer: ArrayBuffer): boolean;

export declare class VoiceMeter {
  /** Milliseconds of microphone audio given so far. */
  readonly now: number;
  /** One microphone frame of `ms` milliseconds, and whether it carries voice. */
  frame(ms: number, isVoiced: boolean): void;
  /** A new turn: nothing of the last one carries over. */
  newTurn(): void;
  /** The platform said the patient started speaking. */
  started(): void;
  /** The platform said the patient's turn ended; ignored within `END_AFTER_START_S` of the start that opened the window. */
  ended(): void;
  /** The voice of the turn's best run inside its window, its pauses not counted, in seconds. */
  readonly voicedS: number;
}

export declare function closeStage(input: {
  /** Seconds of agent audio still to play. */
  remainingS: number;
  turn: {
    /** The platform said the patient started speaking (`UserStartedSpeaking`). */
    patientStarted: boolean;
    /** The voice of the turn's best run around that start, its pauses not counted, in seconds, from the microphone (`VoiceMeter`). */
    voicedS: number;
    /** The patient's words were transcribed (a user `ConversationText`). */
    patientSpoke: boolean;
    agentSpoke: boolean;
    audioDone: boolean;
  };
}): "after_reply" | "patient_turn" | "agent_speaking";
