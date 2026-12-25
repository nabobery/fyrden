import type { TokenRecord } from "@fyrden/adapters-cloudflare/auth";
import { type ActionGrant, asciiFold } from "@fyrden/domain/ci";
import { admitAnonymous, anonymousGit, clientIpOf, publicDetailsOf } from "../anonymous/access.js";
import { chargeRepositoryOwner } from "../costs/payer.js";
import { NO_STORE } from "../http/cache.js";
import { authenticate, SESSION_HEADER } from "../middleware/auth.js";
import { audienceAllows } from "../oauth/resources.js";
import { rateLimitKey } from "../ops/execute.js";
import {
  authorize,
  GIT_PERMISSION,
  grantedRepo,
  type RepoAccess,
  type RepoEntry,
  resolveRepo,
} from "../repos/directory.js";
import { PublicReads } from "../repos/public-reads.js";
import { jobTokenTask } from "../runner/job-tokens.js";
import { type GitContext, gitText } from "./http.js";

/** Token types a git client may use: git tokens and personal access tokens. */
export const GIT_TOKEN_TYPES: ReadonlySet<string> = new Set(["git", "pat"]);

export const REPO_NOT_FOUND = "Repository not found.";

export type GitAccess<A extends TokenRecord | null = TokenRecord | null> =
  | {
      ok: true;
      /** Null for an anonymous fetch of a public repository (`anonymousGit`). */
      auth: A;
      repo: RepoEntry;
      /**
       * For a CI job token, its run's checkout commit (hex), read from the
       * task the token was verified against: upload-pack also serves it and
       * its history, though no ref may reach it any more. Never from the
       * client.
       */
      runCommit?: string;
      /** For a path the job token reads by its action grant: what the repository object must still hold. */
      grant?: { readonly ownerId: string; readonly lastTransfer: string | null };
      /**
       * Read only because the repository is public, with no credential or
       * with no role: the count of its visibility changes when it was let
       * in. Upload-pack asks the object again as it reads, which reads
       * nothing unless the repository is public at that count still
       * (`publicGen`).
       */
      publicGen?: number;
    }
  | { ok: false; response: Response };

/**
 * Authenticates a git request and authorizes it on `owner/name`.
 *
 * - No token, or a bad one: 401 with a Basic challenge, so git asks its
 *   credential helper or prompts. Any user name works; the password is a
 *   git token or a personal access token (Bearer works too). With no
 *   credential, a fetch of a public repository is served where the
 *   deployment serves anonymous git (`anonymousRead`).
 * - A repository that does not exist and one the caller may not see get
 *   the same 404, so a private repository's existence never leaks (as on
 *   GitHub).
 * - Writes verify the token on the D1 primary, so a revoked token cannot
 *   push from a stale cache, and read the directory from the primary.
 * - A CI job token reads its one repository, verified on the primary, and
 *   only while its task is live; 503 when that cannot be told. It may also
 *   fetch its run's checkout commit (`runCommit`). A path its action grant
 *   names is read only as the grant allows (`grantedRepo`), whatever the
 *   actor's role, and is 404 otherwise: never authorized another way.
 */
export async function authorizeGit(
  c: GitContext,
  owner: string,
  name: string,
  access: "write",
  tokenTypes?: ReadonlySet<string>,
): Promise<GitAccess<TokenRecord>>;
export async function authorizeGit(
  c: GitContext,
  owner: string,
  name: string,
  access: RepoAccess,
  tokenTypes?: ReadonlySet<string>,
): Promise<GitAccess>;
export async function authorizeGit(
  c: GitContext,
  owner: string,
  name: string,
  access: RepoAccess,
  /** Token types taken; git's own (smart HTTP) take git tokens and personal access tokens only. */
  tokenTypes: ReadonlySet<string> = GIT_TOKEN_TYPES,
): Promise<GitAccess> {
  const fail = (response: Response): GitAccess => ({ ok: false, response });
  const challenge = { "WWW-Authenticate": 'Basic realm="Fyrden"' };

  const authn = await authenticate(c, access === "write" ? "write" : "read", {
    git: true,
    gitRead: access === "read",
  });
  if (!authn.ok) {
    if (authn.reason === "rate_limited")
      return fail(
        gitText(c, 429, "Too many authentication attempts. Try again later.", {
          "Retry-After": "60",
        }),
      );
    if (authn.reason === "missing") {
      if (access === "read" && anonymousGit(c.env) && noCredential(c))
        return anonymousRead(c, owner, name);
      return fail(gitText(c, 401, "Authentication required.", challenge));
    }
    return fail(gitText(c, 401, "Invalid username or token.", challenge));
  }
  const auth = authn.state.record;
  // An access token for another resource (RFC 8707: the MCP server's) is not taken here.
  const job = auth.type === "job" && access === "read";
  if (
    !(job || tokenTypes.has(auth.type)) ||
    !audienceAllows(auth.audience, new URL(c.req.url).origin, "api")
  ) {
    return fail(
      gitText(
        c,
        403,
        "This token cannot be used with git. Use a git token or a personal access token.",
      ),
    );
  }

  let runCommit: string | undefined;
  let runRepoId: string | undefined;
  let actionGrant: ActionGrant = {};
  if (job) {
    const task = await jobTokenTask(c.env, auth.id, c.get("metrics"));
    if (task === "unavailable")
      return fail(gitText(c, 503, "The job's task cannot be checked now. Try again later."));
    if (task === "ended") return fail(gitText(c, 401, "Invalid username or token.", challenge));
    runCommit = task.sha;
    runRepoId = task.repoId;
    actionGrant = task.actionGrant;
  }

  const limiter = access === "write" ? c.env.RATE_LIMIT_WRITE : c.env.RATE_LIMIT_READ;
  if (!(await limiter.limit({ key: rateLimitKey(auth) })).success) {
    return fail(gitText(c, 429, "Too many requests for this token.", { "Retry-After": "60" }));
  }

  const path = `${asciiFold(owner)}/${asciiFold(name)}`;
  const granted = Object.hasOwn(actionGrant, path) ? actionGrant[path] : undefined;
  let repo: RepoEntry | undefined;
  let publicGen: number | undefined;
  if (granted) {
    // Security: a granted path never falls through to the actor's own access, so an action
    // repository that changed is not read under another authority (an own repository's too).
    repo = await grantedRepo(c.env, granted, owner, name, c.get("metrics"));
    if (!repo) return fail(gitText(c, 404, REPO_NOT_FOUND));
    chargeRepositoryOwner(repo.ownerId);
  } else {
    repo = await resolveRepo(c.env, owner, name, {
      consistency: access === "write" ? "primary" : "cached",
      metrics: c.get("metrics"),
    });
    const publicRead = access === "read" ? new PublicReads() : undefined;
    if (
      !repo ||
      !(await authorize(c.env, auth, repo, GIT_PERMISSION[access], c.get("metrics"), {
        publicRead,
      }))
    )
      return fail(gitText(c, 404, REPO_NOT_FOUND));
    if (publicRead?.has(repo.id)) {
      publicGen = publicRead.generationOf(repo.id);
      if (publicGen === undefined) return fail(gitText(c, 404, REPO_NOT_FOUND));
    }
  }

  c.set("auth", auth);
  c.set("authState", authn.state);
  // The token's repository list already confines it to its run's repository; the run's commit
  // is offered only there.
  return {
    ok: true,
    auth,
    repo,
    ...(runCommit !== undefined && runRepoId === repo.id && { runCommit }),
    ...(granted && { grant: { ownerId: granted.ownerId, lastTransfer: granted.lastTransfer } }),
    ...(publicGen !== undefined && { publicGen }),
  };
}

const noCredential = (c: GitContext) =>
  c.req.header("Authorization") === undefined && c.req.header(SESSION_HEADER) === undefined;

/**
 * What an anonymous fetch of a repository that is not public now gets: the
 * challenge a request with no credential always gets, so a private
 * repository and a missing one look alike and git still asks its
 * credential helper for a private one. Never stored.
 */
export const anonymousRefusal = (c: GitContext): Response =>
  gitText(c, 401, "Authentication required.", {
    "WWW-Authenticate": 'Basic realm="Fyrden"',
    ...NO_STORE,
  });

/**
 * A fetch served only while the repository is public at `gen`, the count
 * it was let in at (`GitAccess.publicGen`), and what it gets once it is
 * not: an anonymous one the challenge (`anonymousRefusal`), a signed-in
 * one the usual 404.
 */
export type PublicOnly =
  { readonly gen: number; readonly by: "anonymous" | "signed-in" } | undefined;

export const publicOnlyRefusal = (c: GitContext, publicOnly: PublicOnly): Response =>
  publicOnly?.by === "anonymous" ? anonymousRefusal(c) : gitText(c, 404, REPO_NOT_FOUND);

/**
 * A fetch with no credential, where the deployment serves anonymous git
 * (`anonymousGit`): of a repository its object has public now, after the
 * client address's limit and before any storage read: discovery by GET
 * and upload-pack by POST only. Upload-pack asks the object again as it
 * reads the refs and packs (`publicGen`). Costs go to the owner the object
 * names at admission. Answers are never stored (`anonymousGitNoStore`).
 */
async function anonymousRead(c: GitContext, owner: string, name: string): Promise<GitAccess> {
  const refused: GitAccess = { ok: false, response: anonymousRefusal(c) };
  const clientIp = clientIpOf(c);
  if (clientIp === undefined || (c.req.method !== "GET" && c.req.method !== "POST")) return refused;
  if (!(await admitAnonymous(c.env, clientIp)))
    return {
      ok: false,
      response: gitText(c, 429, "Too many requests from this address. Try again later.", {
        "Retry-After": "60",
        ...NO_STORE,
      }),
    };
  let repo: RepoEntry | undefined;
  try {
    repo = await resolveRepo(c.env, owner, name, { metrics: c.get("metrics") });
  } catch (error) {
    c.get("log").warn("an anonymous git repository lookup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return refused;
  }
  if (!repo) return refused;
  const shown = await publicDetailsOf(c.env, repo.id, c.get("metrics"), c.get("log"));
  if (!shown) return refused;
  chargeRepositoryOwner(shown.ownerId);
  return { ok: true, auth: null, repo, publicGen: shown.publicGen };
}
