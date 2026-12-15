import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["@fyrden/testing/fast-check-seed"],
    coverage: {
      provider: "istanbul",
      include: ["src/**"],
      reporter: ["text-summary", "json", "lcov"],
      thresholds: { lines: 80 },
    },
  },
});
