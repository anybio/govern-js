// The Settings message for one call, built from deepgram-settings.example.json.
//
// Shared by the scripted-audio driver (`scripts/call.ts`), the browser
// page's local server (`scripts/call-page.ts`) and the local harness. The
// template is read, never written. Exactly four placeholders are filled, in
// the two places they appear (the think endpoint's URL and its headers), in
// one pass, so a value is never searched for a placeholder; every other
// field goes out as the template has it.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

// The service's conversation id rule, from the constants-only module the service reads too.
import { CONVERSATION_ID, MAX_CONVERSATION_ID_CHARS } from "../../src/limits";
import { EXAMPLE_ROOT, SETTINGS_TEMPLATE_PATH } from "../paths";

export { EXAMPLE_ROOT, SETTINGS_TEMPLATE_PATH };

/** The placeholders in the template. */
export const PLACEHOLDERS = {
  host: "THINK_SERVICE_HOST",
  conversationId: "CONVERSATION_ID",
  token: "THINK_SERVICE_TOKEN",
  patientRef: "PATIENT_REF",
} as const;

/**
 * Where each placeholder must appear, and the only place it may: the host and
 * the conversation id in the endpoint URL, the token in the `authorization`
 * header (the one header redaction always covers), the patient reference in
 * `x-govern-patient-ref` (the one the service reads). Header names are
 * matched without regard to case.
 */
const URL_PLACEHOLDERS: readonly string[] = [PLACEHOLDERS.host, PLACEHOLDERS.conversationId];
const HEADER_PLACEHOLDER: Readonly<Record<string, string>> = {
  authorization: PLACEHOLDERS.token,
  "x-govern-patient-ref": PLACEHOLDERS.patientRef,
};
const ANY_PLACEHOLDER = new RegExp(Object.values(PLACEHOLDERS).join("|"), "g");

/** A host name with an optional port. No scheme, path, user info or query. */
const HOST = /^(?=.{1,253}(?::\d{1,5})?$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*(?::\d{1,5})?$/;
/** Printable ASCII with no spaces: safe in a header value and in a log line. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

export interface ThinkEndpoint {
  url: string;
  headers?: Record<string, string>;
}

export interface ThinkFunction {
  name: string;
  description: string;
  parameters: unknown;
  [key: string]: unknown;
}

/** The fields of the Settings message this code reads. Everything else passes through untouched. */
export interface SettingsMessage {
  type: "Settings";
  audio: {
    input: { encoding: string; sample_rate: number };
    output: { encoding: string; sample_rate?: number; container?: string };
  };
  agent: {
    greeting: string;
    think: {
      endpoint: ThinkEndpoint;
      provider: { type: string; model: string; temperature?: number; [key: string]: unknown };
      prompt: string;
      functions?: ThinkFunction[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface CallParams {
  /** The service's public host, for example `abc.example.net` (from THINK_PUBLIC_URL). */
  thinkHost: string;
  conversationId: string;
  /** THINK_SERVICE_TOKEN: the bearer the platform presents on every think request. */
  thinkToken: string;
  /** An opaque, synthetic patient reference. */
  patientRef: string;
}

export function loadSettingsTemplate(path: string = SETTINGS_TEMPLATE_PATH): SettingsMessage {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as SettingsMessage;
  checkTemplate(parsed);
  return parsed;
}

/** A new conversation id per call, as the README's client changes describe. */
export function newConversationId(): string {
  return randomUUID();
}

/**
 * The host to put in the template from a public base URL. Only HTTPS, and
 * only an origin: the template fixes the path.
 */
export function thinkHostFrom(publicUrl: string): string {
  let url: URL;
  try {
    url = new URL(publicUrl.trim());
  } catch {
    throw new Error("THINK_PUBLIC_URL must be an https:// URL, for example https://think.example.net");
  }
  if (url.protocol !== "https:") throw new Error("THINK_PUBLIC_URL must use https: the platform calls the think endpoint over the internet.");
  if (url.username || url.password) throw new Error("THINK_PUBLIC_URL must not carry user info.");
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new Error("THINK_PUBLIC_URL must be an origin only (no path or query): the settings template fixes the path.");
  }
  return url.host;
}

/** Fills the four placeholders. Returns a new object; the template is not changed. */
export function buildSettings(template: SettingsMessage, params: CallParams): SettingsMessage {
  checkTemplate(template);
  if (!HOST.test(params.thinkHost)) throw new Error("The think host must be a host name with an optional port, no scheme or path.");
  if (!CONVERSATION_ID.test(params.conversationId)) {
    throw new Error(`The conversation id must be 1 to ${MAX_CONVERSATION_ID_CHARS} of A-Z a-z 0-9 . _ -`);
  }
  if (params.thinkToken.length < 16 || !HEADER_SAFE.test(params.thinkToken)) {
    throw new Error("THINK_SERVICE_TOKEN must be at least 16 printable characters with no spaces.");
  }
  if (!HEADER_SAFE.test(params.patientRef) || params.patientRef.length > 256) {
    throw new Error("The patient reference must be 1 to 256 printable characters with no spaces.");
  }

  const values: Record<string, string> = {
    [PLACEHOLDERS.host]: params.thinkHost,
    [PLACEHOLDERS.conversationId]: params.conversationId,
    [PLACEHOLDERS.token]: params.thinkToken,
    [PLACEHOLDERS.patientRef]: params.patientRef,
  };
  const settings = structuredClone(template);
  const endpoint = settings.agent.think.endpoint;
  endpoint.url = fill(endpoint.url, values);
  endpoint.headers = Object.fromEntries(Object.entries(endpoint.headers ?? {}).map(([name, value]) => [name, fill(value, values)]));
  return settings;
}

/**
 * A copy for logs and results files: every `authorization` header is
 * replaced, and so is any other header value that carries one of the tokens
 * those headers held. The Settings message carries no platform credential;
 * the platform key travels only in the websocket handshake.
 */
export function redactSettings(settings: SettingsMessage): SettingsMessage {
  const copy = structuredClone(settings);
  const think: unknown = copy.agent?.think;
  // One think provider, or a list of them (the platform's fallback form).
  const headerSets = (Array.isArray(think) ? think : [think])
    .map((entry) => (entry as { endpoint?: { headers?: Record<string, unknown> } } | undefined)?.endpoint?.headers)
    .filter((headers): headers is Record<string, unknown> => !!headers && typeof headers === "object");
  const secrets = new Set<string>();
  for (const headers of headerSets) {
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase() !== "authorization" || typeof value !== "string") continue;
      const token = value.replace(/^\s*bearer\s+/i, "").trim();
      if (token) secrets.add(token);
    }
  }
  for (const headers of headerSets) {
    for (const [name, value] of Object.entries(headers)) {
      const carries = typeof value === "string" && [...secrets].some((secret) => value.includes(secret));
      if (name.toLowerCase() === "authorization" || carries) headers[name] = name.toLowerCase() === "authorization" ? "Bearer <redacted>" : "<redacted>";
    }
  }
  return copy;
}

export interface AudioFormat {
  input: { encoding: string; sampleRate: number };
  output: { encoding: string; sampleRate: number; container: string };
}

/** The audio both clients produce and expect. The template's values are the only source. */
export function audioFormat(settings: SettingsMessage): AudioFormat {
  const { input, output } = settings.audio;
  if (input.encoding !== "linear16" || output.encoding !== "linear16") {
    throw new Error("The call clients stream and play linear16 only; the settings ask for another encoding.");
  }
  if ((output.container ?? "none") !== "none") throw new Error("The call clients expect raw output audio (container none).");
  const outputRate = output.sample_rate ?? input.sample_rate;
  if (!Number.isInteger(input.sample_rate) || input.sample_rate <= 0 || !Number.isInteger(outputRate) || outputRate <= 0) {
    throw new Error("The settings must carry whole-number sample rates.");
  }
  return {
    input: { encoding: input.encoding, sampleRate: input.sample_rate },
    output: { encoding: output.encoding, sampleRate: outputRate, container: output.container ?? "none" },
  };
}

/** One pass: each placeholder is replaced where it stands, and a replacement is never searched again. */
function fill(value: string, values: Record<string, string>): string {
  return value.replace(ANY_PLACEHOLDER, (placeholder) => values[placeholder] ?? placeholder);
}

/**
 * The template's shape, and its placeholders. All four must be present, each
 * where it is filled (see `URL_PLACEHOLDERS` and `HEADER_PLACEHOLDER`), and
 * none may appear anywhere else in the endpoint: in another header, in a
 * header name, or under another key.
 */
function checkTemplate(template: SettingsMessage): void {
  if (template?.type !== "Settings") throw new Error("The settings template must be a Settings message.");
  const think = template.agent?.think;
  if (!think || Array.isArray(think) || !think.endpoint || typeof think.endpoint !== "object" || typeof think.endpoint.url !== "string") {
    throw new Error("The settings template must carry one agent.think with an endpoint url.");
  }
  if (!template.audio?.input || !template.audio?.output) throw new Error("The settings template must carry audio.input and audio.output.");
  const { url, headers = {}, ...rest } = think.endpoint as ThinkEndpoint & Record<string, unknown>;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new Error("The settings template's think endpoint headers must be an object of header names to string values.");
  }
  const found = (value: string): string[] => value.match(ANY_PLACEHOLDER) ?? [];
  const problem = (message: string) => new Error(`The settings template ${message}.`);

  const inUrl = found(url);
  for (const placeholder of inUrl) {
    if (!URL_PLACEHOLDERS.includes(placeholder)) throw problem(`carries ${placeholder} in the think endpoint url, where it is not filled`);
  }
  for (const placeholder of URL_PLACEHOLDERS) {
    if (!inUrl.includes(placeholder)) throw problem(`must carry ${placeholder} in the think endpoint url`);
  }

  const placed = new Set<string>();
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value !== "string") throw problem(`think endpoint header ${JSON.stringify(name)} must be a string`);
    const inName = found(name);
    if (inName.length > 0) throw problem(`carries ${inName[0]} in a header name, where it is not filled`);
    const allowed = HEADER_PLACEHOLDER[name.toLowerCase()];
    for (const placeholder of found(value)) {
      if (placeholder !== allowed) throw problem(`carries ${placeholder} in the ${JSON.stringify(name)} header, where it is not filled`);
      placed.add(placeholder);
    }
  }
  for (const [header, placeholder] of Object.entries(HEADER_PLACEHOLDER)) {
    if (!placed.has(placeholder)) throw problem(`must carry ${placeholder} in the ${header} header`);
  }

  const elsewhere = found(JSON.stringify(rest));
  if (elsewhere.length > 0) throw problem(`carries ${elsewhere[0]} in the think endpoint outside the url and headers`);
}
