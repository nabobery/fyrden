import type { Logger, Metrics } from "@fyrden/adapters-cloudflare/obs";
import type { Context } from "hono";

/**
 * Whether the deployment serves anonymous reads of public repositories
 * through the API (`FYRDEN_ANONYMOUS_READS=on`). Off unless set: a
 * self-hosted opt-in.
 */
export function anonymousReads(env: object): boolean {
  return (env as { FYRDEN_ANONYMOUS_READS?: unknown }).FYRDEN_ANONYMOUS_READS === "on";
}

/**
 * Whether the deployment serves anonymous git fetches and clones of public
 * repositories (`FYRDEN_ANONYMOUS_GIT=on`), apart from `anonymousReads`:
 * a pack costs far more CPU than an API read. Off unless set.
 */
export function anonymousGit(env: object): boolean {
  return (env as { FYRDEN_ANONYMOUS_GIT?: unknown }).FYRDEN_ANONYMOUS_GIT === "on";
}

/** The client's address as Cloudflare saw it, or undefined (then no anonymous request is served). */
export function clientIpOf(c: Pick<Context, "req">): string | undefined {
  const ip = c.req.header("CF-Connecting-IP")?.trim();
  return ip ? ip : undefined;
}

/**
 * Takes one of `ip`'s anonymous requests (`RATE_LIMIT_ANONYMOUS`), before
 * anything reads storage. The binding counts per Cloudflare location, not
 * across the deployment: it bounds a client's rate, not the deployment's spend.
 */
export async function admitAnonymous(env: Pick<Env, "RATE_LIMIT_ANONYMOUS">, ip: string) {
  return (await env.RATE_LIMIT_ANONYMOUS.limit({ key: ip })).success;
}

/**
 * The repository as its object shows it while it is public now, or null.
 * An object that cannot answer is logged and answered as a private
 * repository is, so a failure tells nothing a missing repository would not.
 */
export async function publicDetailsOf(
  env: Pick<Env, "REPO">,
  repoId: string,
  metrics: Metrics,
  log: Logger,
) {
  metrics.count("do.request", { class: "RepoDO", method: "publicDetails" });
  try {
    return await env.REPO.getByName(repoId).publicDetails();
  } catch (error) {
    log.warn("public repository details unavailable", { error });
    return null;
  }
}
