import { describe, expect, it } from "vitest";
import { scenarioEnv } from "../local/scenario-env.ts";

describe("scenarioEnv", () => {
  const env = scenarioEnv(
    {
      PATH: "/usr/bin",
      NODE_DEBUG: "http",
      K6_HTTP_DEBUG: "full",
      HTTPS_PROXY: "http://proxy.invalid:1",
      FYRDEN_LOADTEST_TOKEN: "fyd_synthetic_inherited",
      FYRDEN_LOADTEST_ADMIN_TOKEN: "fyd_synthetic_admin",
    },
    "/tmp/run",
  );

  it("drops what could print or send a credential elsewhere, and the launcher's own variables", () => {
    for (const name of ["NODE_DEBUG", "K6_HTTP_DEBUG", "HTTPS_PROXY", "FYRDEN_LOADTEST_TOKEN"])
      expect(env[name], name).toBeUndefined();
    expect(env.FYRDEN_LOADTEST_ADMIN_TOKEN).toBeUndefined();
  });

  it("keeps the rest and sets k6's usage report off and the temporary directory", () => {
    expect(env).toMatchObject({ PATH: "/usr/bin", K6_NO_USAGE_REPORT: "true", TMPDIR: "/tmp/run" });
  });
});
