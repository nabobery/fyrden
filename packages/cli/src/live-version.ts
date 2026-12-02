import { type WranglerRunner, wrangler } from "./wrangler.ts";

/*
 * The JSON shapes of wrangler's `deployments status --json` and `versions view
 * --json` are read from its source; unverified against a live account.
 */

export interface LiveVersion {
  readonly version_id: string;
  readonly percentage: number;
}

/**
 * The pinned wrangler's answer (`WranglerError.output`) for a Worker with no deployment:
 * "The Worker <name> has no deployments." (wrangler-dist/cli.js, deployments status).
 */
export const NO_DEPLOYMENTS = /no deployments/i;

/** Throws when the answer has no list of versions; a Worker with none throws (`NO_DEPLOYMENTS`). */
export async function liveVersions(
  runner: WranglerRunner,
  worker: string,
  extra: readonly string[] = [],
): Promise<readonly LiveVersion[]> {
  const status = JSON.parse(
    await wrangler(runner, ["deployments", "status", "--name", worker, "--json", ...extra]),
  ) as { versions?: unknown } | null;
  const versions = status?.versions;
  if (!Array.isArray(versions))
    throw new Error(`wrangler deployments status --name ${worker}: no list of versions`);
  return versions as LiveVersion[];
}

/** Plain-text variables only. */
export async function versionVars(
  runner: WranglerRunner,
  worker: string,
  versionId: string,
): Promise<Record<string, string>> {
  const version = JSON.parse(
    await wrangler(runner, ["versions", "view", versionId, "--name", worker, "--json"]),
  ) as { resources: { bindings: { type: string; name: string; text?: string }[] } };
  return Object.fromEntries(
    version.resources.bindings
      .filter((b) => b.type === "plain_text" && b.text !== undefined)
      .map((b) => [b.name, b.text as string]),
  );
}
