// `pnpm run drive -- scripts/conversations/hf-checkin.json [more.json ...] [--set] [--stream] [--model scripted|real]`
//
// Plays scripted conversations through the think service the way the
// platform would, text only, and prints per turn: the decision path, the
// spoken text (truncated) and the latency. Each turn is judged as
// scripts/judge.ts says: with the scripted model (the default) it must take
// the path its script states; with `--model real` it is held to invariants
// instead. The medication question's reading is advisory: the output and
// the count show it, and it never changes the exit code. After each
// conversation it closes the call as the platform's client does, and the
// service records the end; with the scripted model the end reason and the
// ending must be the ones the script states. Exits 1 when a turn or an
// ending fails its judgement, or a line is not played that should have
// been; 2 on a bad command line or a missing key.
//
// `--set` plays the conversation set (scripts/conversations/set/), in order,
// before any file named, and prints the endings and the autonomous rate. The
// local mock it starts pauses a patient and requires a consent on voice, as
// the API does (GOVERN_MOCK_PAUSE_AUTOMATION and GOVERN_MOCK_REQUIRE_CONSENT),
// and it records the consent of every patient the run plays there first
// (the set's, and any file named beside it), as `pnpm run set:consent` does
// for a running service's API. A script's `closing` says how the call
// closes: after the goodbye, on a hang-up before the last line's reply, or
// on a client error. Against an API with no end route, the end reads
// `unsupported` and the run is not failed for it.
//
// With THINK_SERVICE_URL and THINK_SERVICE_TOKEN set it talks to that service.
// Without them it starts the mock and the service locally: keyless with the
// scripted model, or with the Anthropic model (ANTHROPIC_API_KEY) for
// `--model real`.

import { Govern } from "@anybio/govern";

import { linesSent, type ConversationEnding } from "./conversation";
import { loadExampleEnv } from "./call/env";
import { recordSetConsent } from "./consent";
import {
  CONVERSATION_SET,
  SET_MOCK_ENV,
  SetupError,
  loadConversation,
  playAndClose,
  resolveTarget,
  truncate,
  type PlayedTurn,
  type ResolvedTarget,
} from "./harness";
import {
  describeEnding,
  describeEndings,
  describeJudgement,
  describeMarked,
  describeNote,
  judgeEnding,
  takeModelFlag,
  turnRouted,
  unplayedFailures,
  type Judgement,
  type ModelMode,
} from "./judge";

// `.env` here, when it exists, as the call clients read it; what is set in the environment wins.
loadExampleEnv();

const USAGE = "usage: pnpm run drive -- scripts/conversations/hf-checkin.json [more.json ...] [--set] [--stream] [--model scripted|real]";
const OPTIONS: ReadonlySet<string> = new Set(["--stream", "--set"]);

let mode: ModelMode;
let args: string[];
try {
  ({ mode, rest: args } = takeModelFlag(process.argv.slice(2).filter((arg) => arg !== "--")));
} catch (error) {
  console.error(`${(error as Error).message}\n${USAGE}`);
  process.exit(2);
}
const stream = args.includes("--stream");
const playSet = args.includes("--set");
const unknown = args.filter((arg) => arg.startsWith("--") && !OPTIONS.has(arg));
const files = [...(playSet ? CONVERSATION_SET : []), ...args.filter((arg) => !arg.startsWith("--"))];
if (files.length === 0 || unknown.length > 0) {
  console.error(unknown.length > 0 ? `unknown option ${unknown[0]}\n${USAGE}` : USAGE);
  process.exit(2);
}

let resolved: ResolvedTarget;
try {
  resolved = await resolveTarget({ model: mode, ...(playSet ? { mockEnv: { ...SET_MOCK_ENV } } : {}) });
} catch (error) {
  if (!(error instanceof SetupError)) throw error;
  console.error(error.message);
  process.exit(2);
}
const { target, local, budgetMs, stop } = resolved;
let failures = 0;
const judgements: Judgement[] = [];
const expectedEndings: ConversationEnding[] = [];
const playedEndings: ConversationEnding[] = [];
try {
  const where = local ? `Local mock and service (${mode === "real" ? "the Anthropic model" : "keyless, scripted model"}).` : `Service: ${target.url}.`;
  const judged = mode === "real" ? `Real model: each turn is held to the invariants, in a think budget of ${budgetMs} ms.` : "Each turn is held to its script's path.";
  console.log(`${where} ${judged}`);
  if (playSet && local && resolved.config) {
    // The set's consent, on the mock this run started, as `pnpm run set:consent` records it on an API.
    const { governKey, governApplication, governBaseUrl } = resolved.config;
    // Every patient this run plays, the set's and any file named beside it, but a script's `consent: false`.
    const govern = new Govern({ apiKey: governKey, application: governApplication, ...(governBaseUrl ? { baseUrl: governBaseUrl } : {}) });
    const consent = await recordSetConsent(govern, files.map((file) => loadConversation(file)));
    console.log(`Consent granted for ${consent.grant.length} of the run's patients; ${consent.withhold.length} left with none.`);
  } else if (playSet) {
    console.log("Against a running service, record the set's consent on its API first: pnpm run set:consent.");
  }
  for (const file of files) {
    const conversation = loadConversation(file);
    console.log("");
    console.log(`${conversation.name}: ${conversation.patient.name} (synthetic), ${stream ? "SSE" : "JSON"} replies`);
    // Plays the lines, then closes the call as the script says, and the service records the end.
    const { played, close, end } = await playAndClose(target, conversation, { stream, judge: { mode, budgetMs }, onTurn: print });
    const last = played[played.length - 1];
    console.log(`  session ended: ${last?.ended ? `yes (${last.endedBy === "paused" ? "automation paused" : "routed to a person"}), the client ends the call` : "no"}`);
    if (conversation.closing === "hang-up") console.log("  the patient hung up partway through the last line: it was never sent");
    const sent = { ...conversation, turns: linesSent(conversation) };
    const unplayed = unplayedFailures(sent, played.map((p) => ({ judgement: p.judgement, ended: p.ended, path: p.summary?.path ?? null, routed: turnRouted(p.summary) })));
    if (unplayed > 0) console.log(`  ${unplayed} line(s) not played`);
    failures += played.filter((turn) => !turn.judgement.met).length + unplayed;
    judgements.push(...played.map((turn) => turn.judgement));

    const ending = judgeEnding(
      conversation,
      { lines: played.map((turn) => turn.summary), patientRef: true, endReason: end.endReason, endStatus: end.endStatus },
      mode,
    );
    const closed = `${close.close} at ${close.stage}${close.code ? ` (${close.code})` : ""}`;
    const status = !ending.unsupported && end.endStatus && end.endReason === null ? ` (the end is ${end.endStatus})` : "";
    console.log(`  call closed ${closed}: ${describeEnding(ending, conversation)}${status}`);
    if (!ending.met) failures += 1;
    expectedEndings.push(conversation.ending);
    playedEndings.push(ending.ending);
  }
} finally {
  await stop();
}
if (mode === "real") console.log(`\n${describeMarked(judgements)}`);
if (files.length > 1) console.log(`\n${describeEndings(expectedEndings, playedEndings)}`);
if (failures > 0) {
  console.error(`\n${failures} turn(s) or ending(s) ${mode === "real" ? "failed their invariants or were not played" : "did not go as the script states"}.`);
  process.exit(1);
}

function print(played: PlayedTurn): void {
  const path = played.summary?.path ?? "(none)";
  const note = played.judgement.note ? `   medication reading ${describeNote(played.judgement)}` : "";
  const verdict =
    mode === "real" ? `   invariants ${describeJudgement(played.judgement, mode, played.turn.expect)}${note}` : played.judgement.met ? "" : `   expected ${played.turn.expect}`;
  const timing = played.summary
    ? `${played.roundTripMs} ms (model ${played.summary.latencyMs.model}, gate ${played.summary.latencyMs.evaluate})`
    : `${played.roundTripMs} ms`;
  console.log(`  ${played.index + 1}. ${path.padEnd(24)} ${timing}${verdict}`);
  console.log(`     "${truncate(played.reply.content, 96)}"`);
  if (played.speculative.length > 0) {
    // Each speculative request named the one before it; the line names the last. Only a list the API applied is counted.
    const named = [...played.speculative.map((attempt) => attempt.summary), played.summary].map((summary) => summary?.attempts.find((a) => a.applied)?.supersedes.length ?? 0);
    console.log(`     ${played.speculative.length} speculative request(s) dropped before the line; supersedes per request: ${named.join(", ")}`);
  }
}
