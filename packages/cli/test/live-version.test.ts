import { describe, expect, it } from "vitest";
import { isNoDeployments, liveVersions } from "../src/live-version.ts";
import { WranglerError, type WranglerRunner } from "../src/wrangler.ts";

const ARGS = ["deployments", "status", "--name", "fyrden-api", "--json"];
const failed = (stderr: string, stdout = "") =>
  new WranglerError(ARGS, { code: 1, stdout, stderr });

describe("isNoDeployments", () => {
  it("recognises wrangler's error headline for the Worker asked about", () => {
    // As the pinned wrangler's logger prints it: esbuild's formatter with colour on.
    const coloured =
      "\x1b[31m✘ \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m \x1b[1mThe Worker fyrden-api has no deployments.\x1b[0m\n\n";
    expect(isNoDeployments(failed(coloured), "fyrden-api")).toBe(true);
    expect(
      isNoDeployments(
        failed("✘ [ERROR] The Worker fyrden-api has no deployments.\r\n"),
        "fyrden-api",
      ),
    ).toBe(true);
  });

  it("does not take the sentence anywhere but the error headline", () => {
    const footer =
      "✘ [ERROR] A request to the Cloudflare API failed. [code: 10013]\n\n" +
      '🪵  Logs were written to "/tmp/The Worker fyrden-api has no deployments.log"\n';
    expect(isNoDeployments(failed(footer), "fyrden-api")).toBe(false);
    expect(
      isNoDeployments(
        failed("✘ [ERROR] The Worker fyrden-web has no deployments.\n"),
        "fyrden-api",
      ),
    ).toBe(false);
    expect(
      isNoDeployments(new Error("The Worker fyrden-api has no deployments."), "fyrden-api"),
    ).toBe(false);
  });
});

describe("liveVersions", () => {
  it.each(["null", "{}", JSON.stringify({ versions: {} })])(
    "throws when the answer %s has no list of versions",
    async (stdout) => {
      const runner: WranglerRunner = { run: async () => ({ code: 0, stdout, stderr: "" }) };
      await expect(liveVersions(runner, "fyrden-api")).rejects.toThrow(/no list of versions/);
    },
  );
});
