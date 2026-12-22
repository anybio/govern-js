// The JSON messages of a Voice Agent API session, read defensively.
//
// Field names are the documented ones. A message of a type this file does
// not know is kept as it arrived and logged; nothing here throws on a shape
// the platform adds later.

/** Every field `LatencyReport` documents besides `type`. All are seconds, and each may be absent. */
export const LATENCY_FIELDS = [
  "stt_latency",
  "ttt_token_latency",
  "ttt_text_latency",
  "ttt_tool_latency",
  "ttt_thinking_latency",
  "tts_latency",
  "total_latency",
] as const;

export type LatencyField = (typeof LATENCY_FIELDS)[number];
export type LatencyValues = Record<LatencyField, number | null>;

export interface LatencyReport {
  type: "LatencyReport";
  values: LatencyValues;
  /** Fields the report carried that the documentation does not list, as they arrived. */
  extra: Record<string, unknown>;
}

export type ServerMessage =
  | { type: "Welcome"; requestId: string | null }
  | { type: "SettingsApplied" }
  | { type: "ConversationText"; role: "user" | "assistant" | string; content: string; behavior: string | null }
  | { type: "UserStartedSpeaking" }
  | { type: "AgentThinking"; content: string }
  | { type: "AgentStartedSpeaking"; values: Record<string, number | null> }
  | { type: "AgentAudioDone" }
  | LatencyReport
  | { type: "FunctionCallRequest"; functions: FunctionCall[] }
  | { type: "FunctionCallCancelled"; ids: string[] }
  | { type: "Warning"; code: string; description: string }
  | { type: "Error"; code: string; description: string }
  | { type: "History" }
  /**
   * Sent when the patient's turn is confirmed, just after the user's
   * ConversationText. Seen on live sessions with a Flux listen model
   * (`{"type":"EndOfTurn","trigger":"model"}`); the API reference does not
   * list it.
   */
  | { type: "EndOfTurn"; trigger: string | null }
  | { type: "InjectionRefused"; message: string }
  /** Any other type, or a known type whose shape is not the documented one. */
  | { type: "Other"; name: string; problem: string | null };

export interface FunctionCall {
  id: string;
  name: string;
  clientSide: boolean;
  arguments: string;
}

export interface ParsedMessage {
  message: ServerMessage;
  /** The message as it arrived, for the log. */
  raw: Record<string, unknown>;
}

/** Parses one text frame. A frame that is not a JSON object becomes `Other` with the problem named. */
export function parseServerMessage(text: string): ParsedMessage {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { message: { type: "Other", name: "(not JSON)", problem: "the frame is not valid JSON" }, raw: { unparsed_length: text.length } };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { message: { type: "Other", name: "(not an object)", problem: "the frame is not a JSON object" }, raw: { value: raw } };
  }
  const object = raw as Record<string, unknown>;
  return { message: interpret(object), raw: object };
}

function interpret(raw: Record<string, unknown>): ServerMessage {
  const type = typeof raw.type === "string" ? raw.type : "";
  const other = (problem: string | null): ServerMessage => ({ type: "Other", name: type || "(no type)", problem });
  switch (type) {
    case "Welcome":
      return { type, requestId: typeof raw.request_id === "string" ? raw.request_id : null };
    case "SettingsApplied":
    case "UserStartedSpeaking":
    case "AgentAudioDone":
    case "History":
      return { type };
    case "ConversationText":
      if (typeof raw.role !== "string" || typeof raw.content !== "string") return other("ConversationText without a string role and content");
      return {
        type,
        role: raw.role,
        content: raw.content,
        behavior: typeof raw.conversational_behavior === "string" ? raw.conversational_behavior : null,
      };
    case "AgentThinking":
      return { type, content: typeof raw.content === "string" ? raw.content : "" };
    case "EndOfTurn":
      return { type, trigger: typeof raw.trigger === "string" ? raw.trigger : null };
    case "AgentStartedSpeaking":
      return {
        type,
        values: {
          total_latency: seconds(raw.total_latency),
          tts_latency: seconds(raw.tts_latency),
          ttt_latency: seconds(raw.ttt_latency),
        },
      };
    case "LatencyReport":
      return latencyReport(raw);
    case "FunctionCallRequest": {
      if (!Array.isArray(raw.functions)) return other("FunctionCallRequest without a functions array");
      const functions = raw.functions.flatMap((entry): FunctionCall[] => {
        const fn = entry as Record<string, unknown> | null;
        if (!fn || typeof fn.name !== "string") return [];
        return [
          {
            id: typeof fn.id === "string" ? fn.id : "",
            name: fn.name,
            clientSide: fn.client_side === true,
            arguments: typeof fn.arguments === "string" ? fn.arguments : "",
          },
        ];
      });
      return { type, functions };
    }
    case "FunctionCallCancelled": {
      const list = Array.isArray(raw.functions) ? raw.functions : [];
      const ids = list.flatMap((entry) => {
        const id = (entry as Record<string, unknown> | null)?.id;
        return typeof id === "string" ? [id] : [];
      });
      return { type, ids };
    }
    case "Warning":
    case "Error":
      return {
        type,
        code: typeof raw.code === "string" ? raw.code : "(no code)",
        description: typeof raw.description === "string" ? raw.description : "",
      };
    case "InjectionRefused":
      return { type, message: typeof raw.message === "string" ? raw.message : "" };
    default:
      return other(null);
  }
}

/**
 * Reads a LatencyReport. The prose documentation calls every field a float in
 * seconds; the API's schema types them as strings titled float. Both are
 * read; anything else is null, as is an absent field.
 *
 * On a live session each report carries a single field:
 * `stt_latency` alone several times a second while audio streams, then, per
 * turn, `ttt_token_latency`, `ttt_text_latency`, `tts_latency` and
 * `total_latency` in reports of their own. `TurnLatency` gathers them.
 */
export function latencyReport(raw: Record<string, unknown>): LatencyReport {
  const values = Object.fromEntries(LATENCY_FIELDS.map((field) => [field, seconds(raw[field])])) as LatencyValues;
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "type" && !(LATENCY_FIELDS as readonly string[]).includes(key)) extra[key] = value;
  }
  return { type: "LatencyReport", values, extra };
}

/** The fields the platform reports once per turn; `stt_latency` streams with the audio. */
export const PER_TURN_FIELDS = LATENCY_FIELDS.filter((field) => field !== "stt_latency");

/** Every LatencyReport of one turn, gathered. */
export interface TurnLatency {
  /** Per field, the last value the turn's reports carried; null when none did. */
  values: LatencyValues;
  /** Per field, every value in arrival order. */
  series: Record<LatencyField, number[]>;
  reports: number;
}

export function emptyTurnLatency(): TurnLatency {
  return {
    values: Object.fromEntries(LATENCY_FIELDS.map((field) => [field, null])) as LatencyValues,
    series: Object.fromEntries(LATENCY_FIELDS.map((field) => [field, []])) as unknown as Record<LatencyField, number[]>,
    reports: 0,
  };
}

/** Adds one report to a turn's latency. */
export function addLatencyReport(turn: TurnLatency, report: LatencyReport): void {
  turn.reports += 1;
  for (const field of LATENCY_FIELDS) {
    const value = report.values[field];
    if (value === null) continue;
    turn.values[field] = value;
    turn.series[field].push(value);
  }
}

/** True when a report carries a per-turn field: anything besides `stt_latency`. */
export function isTurnReport(report: LatencyReport): boolean {
  return PER_TURN_FIELDS.some((field) => report.values[field] !== null);
}

/** A number of seconds from a number or a numeric string; null for anything else. */
export function seconds(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Client messages the driver and the page send, besides Settings and audio. */
export const clientMessages = {
  keepAlive: () => ({ type: "KeepAlive" as const }),
  functionCallResponse: (call: FunctionCall, content: string) => ({
    type: "FunctionCallResponse" as const,
    id: call.id,
    name: call.name,
    content,
  }),
};
