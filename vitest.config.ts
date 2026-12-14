import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "evals/**/*.test.ts"],
    // Tests must never reach the network or a real database; everything is faked.
    environment: "node",
    testTimeout: 20_000,
  },
});
