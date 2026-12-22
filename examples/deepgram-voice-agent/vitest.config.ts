import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Each file starts its own mock server and service on free ports.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
