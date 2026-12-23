// Paths every script resolves from, defined once.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The example's directory. */
export const EXAMPLE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SETTINGS_TEMPLATE_PATH = resolve(EXAMPLE_ROOT, "deepgram-settings.example.json");
export const RESULTS_DIR = resolve(EXAMPLE_ROOT, "results");
