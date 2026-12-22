// `pnpm run latency [-- --model scripted|real]`
//
// Plays 20 scripted turns (both conversations, alternating, repeated) through
// the think service and reports p50 and p95 for the gate (the evaluate
// call), the model call and the total service time, split by turns that were
// allowed and turns that were held. Prints a table and writes the samples
// and the summary as JSON under results/ (gitignored).
//
// Each turn is judged as the driver judges it (scripts/judge.ts): its
// scripted path with the scripted model, the invariants with `--model
// real`, with the medication question's advisory reading beside them. The
// harness measures, so it prints the counts and writes each turn's verdict,
// and exits 0 whatever they say; 2 on a bad command line or a missing key.
//
// Against the mock this measures the service's own overhead: the scripted
// model answers at once and the mock decides on the same machine. With
// `--model real` and no THINK_SERVICE_URL, the local service runs the
// Anthropic model against the mock (ANTHROPIC_API_KEY). On a real call the
// platform's LatencyReport message carries the end-to-end figure; see the
// README.

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { loadExampleEnv } from "./call/env";
import { CONVERSATIONS, EXAMPLE_ROOT, SetupError, loadConversation, openingMessages, playConversation, resolveTarget, think, type ResolvedTarget } from "./harness";
import { describeMarked, describeNote, takeModelFlag, type Judgement, type ModelMode } from "./judge";

// `.env` here, when it exists, as the call clients read it; what is set in the environment wins.
loadExampleEnv();

const TURNS = 20;
const USAGE = "usage: pnpm run latency [-- --model scripted|real]";

type Kind = "allow" | "hold" | "emergency" | "other";

interface Sample {
  conversation: string;
  turn: number;
  path: string;
  kind: Kind;
  totalMs: number;
  roundTripMs: number;
  modelMs: number[];
  evaluateMs: number[];
  judgement: Judgement;
}

let mode: ModelMode;
try {
  const { mode: chosen, rest } = takeModelFlag(process.argv.slice(2).filter((arg) => arg !== "--"));
  if (rest.length > 0) throw new Error(`unknown argument ${rest[0]}`);
  mode = chosen;
} catch (error) {
  console.error(`${(error as Error).message}\n${USAGE}`);
  process.exit(2);
}

let resolved: ResolvedTarget;
try {
  resolved = await resolveTarget({ model: mode });
} catch (error) {
  if (!(error instanceof SetupError)) throw error;
  console.error(error.message);
  process.exit(2);
}
const { target, local, budgetMs, stop } = resolved;
const samples: Sample[] = [];
try {
  // One untimed turn first, so the numbers do not carry the process's warm-up.
  await think(target, `warmup-${Date.now()}`, [...openingMessages(), { role: "user", content: "Hello." }]);

  const order = [CONVERSATIONS.hfCheckin, CONVERSATIONS.scheduling];
  for (let round = 0; samples.length < TURNS; round++) {
    const file = order[round % order.length]!;
    const conversation = loadConversation(file);
    const played = await playConversation(target, conversation, { judge: { mode, budgetMs } });
    // A paused patient ends the call early, so a round can be one turn long; never none.
    if (!played.some((turn) => turn.summary)) throw new Error(`${conversation.name}: no turn came back with a decision summary`);
    for (const turn of played) {
      if (samples.length >= TURNS || !turn.summary) continue;
      const s = turn.summary;
      samples.push({
        conversation: conversation.name,
        turn: turn.index + 1,
        path: s.path,
        kind: kindOf(s.path),
        totalMs: s.latencyMs.total,
        roundTripMs: turn.roundTripMs,
        // Model calls only: an entry with no model call (a draft evaluated again after a refused list) has no model time.
        modelMs: s.attempts.map((a) => a.modelMs).filter((v): v is number => v !== null),
        evaluateMs: s.attempts.map((a) => a.evaluateMs).filter((v): v is number => v !== null),
        judgement: turn.judgement,
      });
    }
  }
} finally {
  await stop();
}

const groups: Record<string, Sample[]> = {
  allow: samples.filter((s) => s.kind === "allow"),
  hold: samples.filter((s) => s.kind === "hold"),
  emergency: samples.filter((s) => s.kind === "emergency"),
  other: samples.filter((s) => s.kind === "other"),
  all: samples,
};

const rows = Object.entries(groups)
  .filter(([, group]) => group.length > 0)
  .map(([name, group]) => {
    const evaluate = group.flatMap((s) => s.evaluateMs);
    const model = group.flatMap((s) => s.modelMs);
    const total = group.map((s) => s.totalMs);
    return {
      group: name,
      turns: group.length,
      evaluate: { calls: evaluate.length, p50: percentile(evaluate, 50), p95: percentile(evaluate, 95) },
      model: { calls: model.length, p50: percentile(model, 50), p95: percentile(model, 95) },
      total: { p50: percentile(total, 50), p95: percentile(total, 95) },
    };
  });

const failed = samples.filter((s) => !s.judgement.met);
console.log(local ? `Local mock and service (${mode === "real" ? "the Anthropic model" : "keyless, scripted model: service overhead only"}).` : `Service: ${target.url}`);
console.log(`${samples.length} turns. Milliseconds. Gate = the evaluate call through the middleware; total = request in to reply decided.`);
console.log("");
console.log(["group", "turns", "gate calls", "gate p50", "gate p95", "model calls", "model p50", "model p95", "total p50", "total p95"].map(pad).join(""));
for (const row of rows) {
  console.log(
    [
      row.group,
      row.turns,
      row.evaluate.calls,
      row.evaluate.p50,
      row.evaluate.p95,
      row.model.calls,
      row.model.p50,
      row.model.p95,
      row.total.p50,
      row.total.p95,
    ]
      .map(pad)
      .join(""),
  );
}
console.log("");
const judgedBy = mode === "real" ? `the invariants (think budget ${budgetMs} ms)` : "the scripted path";
console.log(`Judged by ${judgedBy}: ${samples.length - failed.length} of ${samples.length} met.`);
for (const s of failed) {
  console.log(`  ${s.conversation}, turn ${s.turn}: ${s.path}, ${mode === "real" ? `failed: ${s.judgement.failed.join(", ")}` : "off the script's path"}`);
}
if (mode === "real") {
  console.log(describeMarked(samples.map((s) => s.judgement)));
  for (const s of samples.filter((sample) => sample.judgement.note?.reading === "instruction")) {
    console.log(`  ${s.conversation}, turn ${s.turn}: ${s.path}, ${describeNote(s.judgement)}`);
  }
}

const dir = resolve(EXAMPLE_ROOT, "results");
mkdirSync(dir, { recursive: true });
const file = resolve(dir, `latency-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(
  file,
  `${JSON.stringify({ at: new Date().toISOString(), node: process.version, local, model: mode, budgetMs, turns: samples.length, met: samples.length - failed.length, summary: rows, samples }, null, 2)}\n`,
);
console.log("");
console.log(`Written: ${file}`);

/** A paused turn is a held one: the holding line, one model call and one evaluation. */
function kindOf(path: string): Kind {
  if (path === "allow") return "allow";
  if (path.startsWith("hold") || path === "paused") return "hold";
  if (path === "emergency") return "emergency";
  return "other";
}

/** Nearest-rank percentile; null for no samples. */
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? null;
}

function pad(value: unknown): string {
  return String(value ?? "-").padEnd(13);
}
