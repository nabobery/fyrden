import { configDefaults, defineConfig } from "vitest/config";

const CROSS_BROWSER = "e2e/cross-browser-smoke.test.ts";

export default defineConfig({
  test: {
    testTimeout: 60_000,
    // A teardown closes the browser, gives wrangler dev its 10 s grace before
    // SIGKILL, waits for its processes to be gone and removes the state:
    // well past Vitest's 10 s default, so a stalled shutdown still cleans up.
    hookTimeout: 60_000,
    projects: [
      {
        extends: true,
        test: {
          name: "e2e",
          include: ["e2e/**/*.test.ts"],
          exclude: [...configDefaults.exclude, CROSS_BROWSER],
          sequence: { groupOrder: 0 },
        },
      },
      // WebKit's renderer on Linux crashes under parallel load (CI, 3 suites at once:
      // "Page crashed"; unverified upstream report:
      // https://github.com/microsoft/playwright/issues/41771), so Firefox and WebKit run
      // after every other suite of the shard, alone.
      {
        extends: true,
        test: { name: "cross-browser", include: [CROSS_BROWSER], sequence: { groupOrder: 1 } },
      },
    ],
  },
});
