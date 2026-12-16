import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    coverage: {
      provider: "istanbul",
      include: ["api/**", "git/**", "local/**"],
      reporter: ["text-summary", "json", "lcov"],
    },
  },
});
