// The local server behind the browser call page (`pnpm run call:page`).
//
// It serves the page from client/. For each call it builds the Settings with
// the same builder as the driver (`POST /api/call`). Once the page has the
// microphone, it mints a short-lived token with the platform API key
// (`POST /api/token`), which the page uses at once to open the websocket.
// When the call ends, it passes the page's report of how it closed to the
// service (`POST /api/session/:id/close`), which records the conversation's
// end.
// The API key never leaves this process: the page gets the token, which only
// opens the websocket. The Settings carry THINK_SERVICE_TOKEN in the think
// endpoint's header, and the page sends them itself, so the page does hold
// that token for the call. That is why this server listens on the loopback
// interface only, answers only requests addressed to a loopback host, and is
// for development with synthetic patients. A production client opens the
// websocket from a server.

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";

import { BadCloseReport, parseCloseReport, type CloseReport } from "../../src/close";
import { MAX_CONVERSATION_ID_CHARS } from "../../src/limits";
import { AGENT_URL, GrantRefused, accessTokenProtocols, mintAccessToken, reportClose, sessionView } from "./platform";
import { buildSettings, newConversationId, type SettingsMessage } from "./settings";

/** The header every API call from the page carries. A cross-origin page cannot send it without a preflight this server never answers. */
export const PAGE_HEADER = "x-call-page";

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/call.js": { file: "call.js", type: "text/javascript; charset=utf-8" },
  "/close-stage.js": { file: "close-stage.js", type: "text/javascript; charset=utf-8" },
  "/capture-worklet.js": { file: "capture-worklet.js", type: "text/javascript; charset=utf-8" },
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** `GET /api/session/:id`, for a conversation id the service takes. */
const SESSION_PATH = new RegExp(`^/api/session/([A-Za-z0-9._-]{1,${MAX_CONVERSATION_ID_CHARS}})$`);
/** `POST /api/session/:id/close`: the page's report of how the call closed, passed on to the service. */
const CLOSE_PATH = new RegExp(`^/api/session/([A-Za-z0-9._-]{1,${MAX_CONVERSATION_ID_CHARS}})/close$`);
/** A close report is a few fields of codes. */
const MAX_CLOSE_BODY_BYTES = 4096;

/** The page loads its own scripts and talks to this server and the platform's websocket, nothing else. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  `connect-src 'self' ${new URL(AGENT_URL).origin}`,
  "media-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export interface PageServerOptions {
  apiKey: string;
  template: SettingsMessage;
  thinkHost: string;
  thinkToken: string;
  /** Where this server reads `GET /sessions/:id` for the page. */
  serviceUrl: string;
  patientRef: string;
  clientDir: string;
  tokenTtlSeconds?: number;
  fetch?: typeof fetch;
  /** One line per event: ids and statuses only. */
  log?: (line: string) => void;
}

/** `POST /api/call`: the call's id and Settings. No credential for the platform. */
export interface CallSetup {
  conversationId: string;
  settings: SettingsMessage;
}

/** `POST /api/token`: what opens the websocket, minted when the page is ready to use it. */
export interface CallToken {
  agentUrl: string;
  /** The websocket subprotocols that carry the token: `["bearer", <token>]`. */
  protocols: string[];
  expiresIn: number | null;
}

export function createPageServer(options: PageServerOptions): Server {
  const log = options.log ?? (() => {});
  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      log(`error: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) sendJson(res, 500, { error: "The page server failed." });
      else res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!loopbackHost(req.headers.host)) return sendJson(res, 403, { error: "This server answers loopback hosts only." });
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const method = req.method ?? "GET";

    const asset = STATIC[path];
    if (asset) {
      if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
      const body = readFileSync(resolve(options.clientDir, asset.file));
      res.writeHead(200, {
        "content-type": asset.type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(asset.file.endsWith(".html") ? { "content-security-policy": CONTENT_SECURITY_POLICY, "referrer-policy": "no-referrer" } : {}),
      });
      res.end(body);
      return;
    }

    if (!path.startsWith("/api/")) return sendJson(res, 404, { error: "Not found" });
    if (req.headers[PAGE_HEADER] !== "1") return sendJson(res, 403, { error: `Requests to /api/ need the ${PAGE_HEADER} header.` });

    if (path === "/api/call") {
      if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
      const conversationId = newConversationId();
      const settings = buildSettings(options.template, {
        thinkHost: options.thinkHost,
        conversationId,
        thinkToken: options.thinkToken,
        patientRef: options.patientRef,
      });
      log(`call ${conversationId}: settings built`);
      const setup: CallSetup = { conversationId, settings };
      return sendJson(res, 200, setup);
    }

    if (path === "/api/token") {
      if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
      let grant: { accessToken: string; expiresIn: number | null };
      try {
        grant = await mintAccessToken({
          apiKey: options.apiKey,
          ttlSeconds: options.tokenTtlSeconds ?? 30,
          ...(options.fetch ? { fetch: options.fetch } : {}),
        });
      } catch (error) {
        const message = error instanceof GrantRefused ? error.message : "The grant endpoint could not be reached.";
        log(`token refused: ${message}`);
        return sendJson(res, 502, { error: message });
      }
      log("token minted");
      const token: CallToken = { agentUrl: AGENT_URL, protocols: accessTokenProtocols(grant.accessToken), expiresIn: grant.expiresIn };
      return sendJson(res, 200, token);
    }

    // The call closed: the page says how, and the service records the conversation's end once.
    const closing = path.match(CLOSE_PATH);
    if (closing) {
      if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
      let report: CloseReport;
      try {
        report = parseCloseReport(JSON.parse(await readBody(req)));
      } catch (error) {
        const message = error instanceof BadCloseReport ? error.message : "The body must be a close report: { close, stage, code? }.";
        return sendJson(res, 400, { error: message });
      }
      try {
        const end = await reportClose({ url: options.serviceUrl, token: options.thinkToken }, closing[1]!, report, options.fetch);
        if (!end) return sendJson(res, 404, { error: "The service never saw this conversation: nothing to end." });
        log(`call ${closing[1]}: closed ${report.close} at ${report.stage}, end ${end.endReason ?? end.endStatus ?? "none"}`);
        return sendJson(res, 200, end);
      } catch (error) {
        return sendJson(res, 502, { error: error instanceof Error ? error.message : "The think service could not be reached." });
      }
    }

    // The service's conversation id rule (src/limits.ts).
    const session = path.match(SESSION_PATH);
    if (session) {
      if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
      try {
        const view = await sessionView({ url: options.serviceUrl, token: options.thinkToken }, session[1]!, options.fetch);
        if (!view) return sendJson(res, 404, { error: "No such conversation yet" });
        return sendJson(res, 200, view);
      } catch (error) {
        return sendJson(res, 502, { error: error instanceof Error ? error.message : "The think service could not be read." });
      }
    }

    return sendJson(res, 404, { error: "Not found" });
  }
}

/** The request body as text, refused past `MAX_CLOSE_BODY_BYTES`. */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_CLOSE_BODY_BYTES) {
        req.pause();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function loopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return LOOPBACK_HOSTS.has(name.toLowerCase());
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(json);
}
