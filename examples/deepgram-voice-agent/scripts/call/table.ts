// The per-turn table the call driver prints, and the rows it writes as JSON.

import { describeJudgement, describeNote, type Judgement, type ModelMode } from "../judge";
import { LATENCY_FIELDS, type LatencyValues } from "./messages";

export interface TurnRow {
  /** 1 for the patient's first line; the greeting is not a turn. */
  turn: number;
  /** The decision path the scripted conversation expects. */
  expected: string;
  /** The path the service reports for the turn (`GET /sessions/:id`), or null when it could not be read. */
  path: string | null;
  /** The turn judged as the run's model mode says (scripts/judge.ts): its scripted path, or the invariants. */
  judgement: Judgement;
  /** The platform's LatencyReport for the turn, every documented field; null when none arrived. */
  latency: LatencyValues | null;
  /** The service's own `latencyMs.total` for the turn, in milliseconds; null when unknown. */
  serviceTotalMs: number | null;
  /** Think requests the service logged for this turn, when its log was given; null otherwise. */
  thinkRequests: number | null;
  /** What went wrong on the turn, if anything: a timeout, a warning code, a missing reply. */
  notes: string[];
}

const LATENCY_COLUMNS = ["total_latency s", "ttt_text_latency s", "tts_latency s", "service total ms", "think requests", "notes"] as const;

/** The columns, by mode: the scripted model's expected path, or the real model's invariants and the medication question's advisory reading. */
export function tableColumns(mode: ModelMode = "scripted"): string[] {
  return mode === "scripted"
    ? ["turn", "expected path", "service path", ...LATENCY_COLUMNS]
    : ["turn", "service path", "invariants", "medication reading", ...LATENCY_COLUMNS];
}

/** The table as fixed-width text: one header line, one line per turn. Absent values print as "-". */
export function formatTable(rows: readonly TurnRow[], mode: ModelMode = "scripted"): string {
  const cells = rows.map((row) => {
    const path = row.path === null ? "-" : row.path;
    const judged =
      mode === "scripted"
        ? [row.expected, row.path === null || row.judgement.met ? path : `${path} (expected ${row.expected})`]
        : [path, describeJudgement(row.judgement, mode, row.expected), describeNote(row.judgement)];
    return [
      String(row.turn),
      ...judged,
      secondsCell(row.latency?.total_latency),
      secondsCell(row.latency?.ttt_text_latency),
      secondsCell(row.latency?.tts_latency),
      row.serviceTotalMs === null ? "-" : String(round(row.serviceTotalMs, 1)),
      row.thinkRequests === null ? "-" : String(row.thinkRequests),
      row.notes.length > 0 ? row.notes.join("; ") : "",
    ];
  });
  const header = tableColumns(mode);
  const widths = header.map((name, i) => Math.max(name.length, ...cells.map((line) => line[i]!.length)));
  const line = (values: readonly string[]) =>
    values
      .map((value, i) => (i === values.length - 1 ? value : value.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [line(header), ...cells.map(line)].join("\n");
}

/** The rows whose turn failed its judgement: off its scripted path, or an invariant not met. */
export function failedRows(rows: readonly TurnRow[]): TurnRow[] {
  return rows.filter((row) => !row.judgement.met);
}

/** Every LatencyReport field of every turn, in a stable order, for the JSON samples. */
export function latencySamples(rows: readonly TurnRow[]): Record<string, number | null>[] {
  return rows.map((row) => ({
    turn: row.turn,
    ...Object.fromEntries(LATENCY_FIELDS.map((field) => [field, row.latency?.[field] ?? null])),
    service_total_ms: row.serviceTotalMs,
  }));
}

function secondsCell(value: number | null | undefined): string {
  return value === null || value === undefined ? "-" : round(value, 3).toFixed(3);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
