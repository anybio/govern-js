// `pnpm run set:consent [-- more.json ...]`
//
// Records a granted consent, through the SDK, for every synthetic
// patient of the conversation set, and of any file named, but a patient whose script needs none
// (scripts/consent.ts), so a run of the set against an application needs no
// manual step. Safe to run before every run. Reads ANYBIO_GOVERN_KEY,
// ANYBIO_GOVERN_BASE_URL and ANYBIO_GOVERN_APPLICATION from the environment
// or `.env` here, as the service does. Exits 2 on an option (it takes none)
// or without a key, 1 when the API refuses a call. `pnpm run drive -- --set`
// does the same for the mock it starts itself.

import { Govern, isGovernError } from "@anybio/govern";

import { fail, loadExampleEnv } from "./call/env";
import { recordSetConsent } from "./consent";
import { CONVERSATION_SET, loadConversation } from "./conversation";

const USAGE = "usage: pnpm run set:consent [-- more.json ...]";

// Any conversation file named, beside the set: `pnpm run set:consent -- scripts/conversations/hf-checkin.json`.
const extra = process.argv.slice(2).filter((arg) => arg !== "--");
// A conversation path never starts with a dash: anything that does is an option, and there are none.
const options = extra.filter((arg) => arg.startsWith("-"));
if (options.length > 0) fail(`unknown option ${options[0]}\n${USAGE}`);

loadExampleEnv();

const apiKey = process.env.ANYBIO_GOVERN_KEY?.trim();
if (!apiKey) fail("ANYBIO_GOVERN_KEY is not set: the application key, or a gk_ key for the mock.");
const baseUrl = process.env.ANYBIO_GOVERN_BASE_URL?.trim() || undefined;
const application = process.env.ANYBIO_GOVERN_APPLICATION?.trim() || "voice-agent-example";

const conversations = [...CONVERSATION_SET, ...extra].map((file) => loadConversation(file));
const govern = new Govern({ apiKey, application, ...(baseUrl ? { baseUrl } : {}) });
try {
  const { grant, withhold } = await recordSetConsent(govern, conversations);
  console.log(`Granted consent for ${grant.length} synthetic patient(s) at ${baseUrl ?? "the API"}; left ${withhold.length} with none, as their scripts need.`);
} catch (error) {
  console.error(`The consent could not be recorded: ${isGovernError(error) ? error.message : String(error)}`);
  process.exit(1);
}
