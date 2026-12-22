// `pnpm run call -- scripts/conversations/hf-checkin.json [more.json ...] [--set] [--service-log results/service.log] [--skip-healthcheck] [--model scripted|real]`
//
// `--set` plays the conversation set (scripts/conversations/set/) first, in
// its order. Once each call has closed, the driver tells the service how
// (`POST /sessions/:id/close`), the service records the conversation's end,
// and with the scripted model the end reason and the ending must be the ones
// the script states.
//
// Places a real call through Deepgram's Voice Agent API to the think service,
// with a synthetic patient whose lines are synthesised speech. For each
// conversation it opens the websocket with DEEPGRAM_API_KEY, sends the
// Settings built from deepgram-settings.example.json (the think endpoint on
// THINK_PUBLIC_URL, a new conversation id, THINK_SERVICE_TOKEN and the
// patient reference), streams each line at real-time pace, waits for the
// agent's reply, and reads the service's view of the turn. It prints a
// per-turn table and writes, under results/ (gitignored): every JSON message
// with a timestamp, the agent's audio as WAV files, and the samples as JSON.
// Exits 1 when a call does not go to plan (see `failureReasons` in
// call/report.ts): an Error message from the platform, the platform closing
// the connection or not answering in time, a line with no reply, a failure
// in the driver, a line not played, or a turn that fails its judgement
// (scripts/judge.ts): off the path its script states with the scripted
// model, or an invariant not met with `--model real`. The medication
// question's reading is advisory: the table and the count show it, and it
// never changes the exit code. Exits 2 on a bad
// command line, a missing variable or a failed health check, before any
// call.
//
// Synthetic patients only: the console and the results carry transcripts.
// Each line is synthesised once and cached under results/tts-cache/.
//
// Loads no service or SDK code: it runs without the root package built.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { wavFile } from "./call/audio";
import { runCall, type LogEntry, type TurnRecord } from "./call/driver";
import { fail, loadExampleEnv, readCallEnv } from "./call/env";
import {
  AGENT_URL,
  DEFAULT_PATIENT_VOICE,
  apiKeyProtocols,
  checkHealth,
  reportClose,
  serviceLogLines,
  synthesise,
  type EndView,
  type ServiceTurnLine,
} from "./call/platform";
import { USAGE, UsageError, closeReportOf, describeEnd, failureReasons, parseCallArgs, resultDirName, rowFor, type CallArgs } from "./call/report";
import { audioFormat, buildSettings, loadSettingsTemplate, newConversationId, redactSettings, thinkHostFrom } from "./call/settings";
import { formatTable, latencySamples } from "./call/table";
import { closesOnTheClientSide, loadConversation, truncate, type ConversationEnding } from "./conversation";
import { describeEnding, describeEndings, describeMarked, judgeEnding, type Judgement } from "./judge";
import { RESULTS_DIR } from "./paths";

let args: CallArgs;
try {
  args = parseCallArgs(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  fail(`${error.message}\n${USAGE}`);
}
const serviceLog = args.serviceLog === null ? null : resolve(args.serviceLog);
if (serviceLog && existsSync(serviceLog) && !statSync(serviceLog).isFile()) fail(`--service-log ${args.serviceLog} is not a file.\n${USAGE}`);

loadExampleEnv();
const env = readCallEnv();
const { apiKey, publicUrl, thinkToken, serviceUrl } = env;
const voice = env.voice(DEFAULT_PATIENT_VOICE);

let thinkHost: string;
try {
  thinkHost = thinkHostFrom(publicUrl);
} catch (error) {
  fail((error as Error).message);
}

if (args.healthcheck) {
  // Before any credit is spent: the platform must be able to reach the service.
  const problem = await checkHealth(thinkHost);
  if (problem) {
    fail(
      `${problem}. The platform checks the think endpoint's host when it applies the Settings and refuses one that does not resolve or is not public (INVALID_SETTINGS). ` +
        'Expose the service on a public HTTPS URL first; see "Making a call" in the README.',
    );
  }
}

const template = loadSettingsTemplate();
const format = audioFormat(template);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const judge = { mode: args.model, budgetMs: env.budgetMs };
console.log(
  args.model === "real"
    ? `Real model: each turn is held to the invariants, in a think budget of ${env.budgetMs} ms.`
    : "Scripted model: each turn is held to its script's path.",
);
let failures = 0;
const judgements: Judgement[] = [];
const expectedEndings: ConversationEnding[] = [];
const playedEndings: ConversationEnding[] = [];

for (const [index, file] of args.files.entries()) {
  const conversation = loadConversation(file);
  console.log("");
  console.log(`${conversation.name}: ${conversation.patient.name} (synthetic)`);
  if (closesOnTheClientSide(conversation)) {
    // A hang-up mid-line and a lost session are the client's own doing: the text driver simulates them, a real call cannot script them.
    console.log(`  skipped: it closes on a ${conversation.closing}, which only the text driver (pnpm run drive -- --set) simulates`);
    continue;
  }
  const outDir = resolve(RESULTS_DIR, resultDirName(stamp, index, file));
  mkdirSync(outDir, { recursive: true });

  // The lines are independent: synthesise (or read from the cache) all at once.
  const lines = (
    await Promise.all(
      conversation.turns.map((turn) =>
        synthesise({ text: turn.say, voice, sampleRate: format.input.sampleRate }, { apiKey, cacheDir: resolve(RESULTS_DIR, "tts-cache") }),
      ),
    )
  ).map((speech) => speech.pcm);
  console.log(`  ${lines.length} lines ready (${voice}, linear16 at ${format.input.sampleRate} Hz, cached under results/tts-cache/)`);

  const conversationId = newConversationId();
  const patientRef = env.patientRef(conversation.patient.ref);
  const settings = buildSettings(template, { thinkHost, conversationId, thinkToken, patientRef });
  const log: LogEntry[] = [];
  const result = await runCall({
    conversation,
    settings,
    conversationId,
    lines,
    url: AGENT_URL,
    protocols: apiKeyProtocols(apiKey),
    service: { url: serviceUrl, token: thinkToken },
    log: (entry) => log.push(entry),
    narrate: (line) => console.log(`  ${line}`),
  });

  // The service logs a turn once its outcome reports are sent; give the last one a moment.
  let serviceLines: ServiceTurnLine[] | null = null;
  if (serviceLog) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      serviceLines = existsSync(serviceLog) ? serviceLogLines(readFileSync(serviceLog, "utf8"), conversationId) : null;
      if (!serviceLines) console.log(`  (no service log at ${serviceLog})`);
    } catch (error) {
      console.log(`  (the service log could not be read: ${error instanceof Error ? error.message : String(error)})`);
    }
  }

  // The agent session is closed: tell the service how, and it records the conversation's end once.
  const close = closeReportOf(result);
  let end: EndView | null = null;
  try {
    end = await reportClose({ url: serviceUrl, token: thinkToken }, conversationId, close);
    if (!end) console.log("  (the service never saw this conversation: nothing to end)");
  } catch (error) {
    console.log(`  (the close could not be reported: ${error instanceof Error ? error.message : String(error)})`);
  }
  const ending = judgeEnding(
    conversation,
    { lines: result.turns.map((turn) => turn.decision), patientRef: true, endReason: end?.endReason ?? null, endStatus: end?.endStatus ?? null },
    args.model,
  );
  expectedEndings.push(conversation.ending);
  playedEndings.push(ending.ending);

  const rows = result.turns.map((turn) => rowFor(turn, serviceLines, conversation, judge));
  console.log("");
  console.log(`  conversation ${conversationId}, request ${result.requestId ?? "?"}, ended: ${describeEnd(result)}`);
  console.log(`  closed ${close.close} at ${close.stage}${close.code ? ` (${close.code})` : ""}: ${describeEnding(ending, conversation)}`);
  console.log("");
  console.log(formatTable(rows, args.model).replace(/^/gm, "  "));
  judgements.push(...rows.map((row) => row.judgement));

  writeFileSync(resolve(outDir, "messages.jsonl"), log.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  for (const turn of [result.greeting, ...result.turns]) {
    if (turn.agentAudioBytes === 0) continue;
    const name = turn.index === 0 ? "agent-00-greeting.wav" : `agent-${String(turn.index).padStart(2, "0")}.wav`;
    writeFileSync(resolve(outDir, name), wavFile(Buffer.concat(turn.agentAudio), format.output.sampleRate));
  }
  writeFileSync(
    resolve(outDir, "samples.json"),
    `${JSON.stringify(
      {
        at: new Date().toISOString(),
        conversation: conversation.name,
        conversationId,
        requestId: result.requestId,
        end: result.end,
        error: result.error,
        closed: result.closed,
        failure: result.failure,
        close,
        recordedEnd: end,
        ending,
        framesSent: result.framesSent,
        settings: redactSettings(settings),
        judged: judge,
        rows,
        latency: latencySamples(rows),
        turns: [result.greeting, ...result.turns].map(summary),
        serviceLog: serviceLines,
      },
      null,
      2,
    )}\n`,
  );
  console.log("");
  console.log(`  Written: ${outDir}`);

  const reasons = failureReasons(result, conversation, rows, args.model, ending);
  if (reasons.length > 0) {
    failures += 1;
    console.error(`  ${conversation.name}: ${reasons.join("; ")}`);
  }
}
if (args.model === "real") console.log(`\n${describeMarked(judgements)}`);
if (args.files.length > 1) console.log(`\n${describeEndings(expectedEndings, playedEndings)}`);
process.exit(failures > 0 ? 1 : 0);

function summary(turn: TurnRecord) {
  const { agentAudio: _audio, ...rest } = turn;
  return { ...rest, say: turn.say === null ? null : truncate(turn.say, 200) };
}
