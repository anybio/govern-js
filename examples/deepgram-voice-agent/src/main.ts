// `pnpm start`: run the think service from the environment (and `.env` when present).

import { existsSync } from "node:fs";

import { configFromEnv } from "./config";
import { createService } from "./server";

if (existsSync(".env")) process.loadEnvFile(".env");

const config = configFromEnv();
const service = createService(config);

service.server.listen(config.port, () => {
  console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      event: "listening",
      port: config.port,
      model: config.scripted ? "scripted" : config.thinkModel,
      govern_base_url: config.governBaseUrl ?? "default",
      budget_ms: config.budgetMs,
      govern_timeout_ms: config.governTimeoutMs,
      end_call_tool: config.endCallTool,
    }),
  );
});

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  service.close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
