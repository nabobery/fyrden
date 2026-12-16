import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./src/fast-check-seed.ts"],
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "json", "lcov"],
    },
  },
});
