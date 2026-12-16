import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

function localWorkers(): { maxWorkers?: number } {
  const workers = Number(process.env.FYRDEN_TEST_WORKERS) || (process.env.CI ? 0 : 2);
  return workers > 0 ? { maxWorkers: workers } : {};
}

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    ...localWorkers(),
    // The shell's environment does not reach tests in workerd; Vitest's test.env does
    // (measured 2026-12-16, @cloudflare/vitest-plugin 1.4.12).
    env: { FYRDEN_FC_SEED: process.env.FYRDEN_FC_SEED ?? "" },
    setupFiles: ["./test/setup/log-capture.ts", "@fyrden/testing/fast-check-seed"],
    // Istanbul only: V8 coverage is not supported inside workerd.
    coverage: {
      provider: "istanbul",
      include: ["src/**"],
      reporter: ["text-summary", "json", "lcov"],
    },
  },
});
