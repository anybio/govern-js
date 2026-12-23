// `pnpm run call:page`
//
// Serves a minimal browser page on http://127.0.0.1:8090 (CALL_PAGE_PORT) for
// holding a conversation with the gated agent through Deepgram's Voice Agent
// API: the microphone in, the agent's audio out, the transcript and the
// LatencyReport values per turn, and one button that starts and ends the
// call. For each call this server builds the Settings with the same builder
// as `pnpm run call`, and mints a short-lived token with DEEPGRAM_API_KEY,
// which stays on this machine, once the page has the microphone.
//
// Synthetic patients only: the page shows what is said.
//
// Loads no service or SDK code: it runs without the root package built.

import { resolve } from "node:path";

import { fail, loadExampleEnv, readCallEnv } from "./call/env";
import { createPageServer } from "./call/page-server";
import { checkHealth } from "./call/platform";
import { loadSettingsTemplate, thinkHostFrom } from "./call/settings";
import { EXAMPLE_ROOT } from "./paths";

loadExampleEnv();
const env = readCallEnv();
const { apiKey, publicUrl, thinkToken, serviceUrl } = env;
const patientRef = env.patientRef("synthetic-browser-0001");
const port = env.pagePort;

let thinkHost: string;
try {
  thinkHost = thinkHostFrom(publicUrl);
} catch (error) {
  fail((error as Error).message);
}

const problem = await checkHealth(thinkHost);
if (problem) console.warn(`Warning: ${problem}. The platform refuses Settings whose think host does not resolve or is not public.`);

const server = createPageServer({
  apiKey,
  template: loadSettingsTemplate(),
  thinkHost,
  thinkToken,
  serviceUrl,
  patientRef,
  clientDir: resolve(EXAMPLE_ROOT, "client"),
  log: (line) => console.log(`${new Date().toISOString()} ${line}`),
});

// Loopback only: the page receives a token and the Settings, which carry THINK_SERVICE_TOKEN.
server.listen(port, "127.0.0.1", () => {
  console.log(`Call page: http://127.0.0.1:${port}/`);
  console.log(`Think endpoint: https://${thinkHost}/v1/chat/completions/<conversation id>, patient ${patientRef} (synthetic)`);
});

const shutdown = () => server.close(() => process.exit(0));
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
