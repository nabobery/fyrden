// Fills an instance with the public demo through its public API, as its administrator: `atlas`
// in an organization the administrator owns, a three-layer stack of pull requests with a review
// and an agent's comment, and an issue. Each step first reads what is there, so a second run
// changes nothing and a run that stopped part way goes on from where it stopped. It refuses an
// `atlas` it did not make, and an `ada` or `bo` that holds no role on `atlas`, rather than publish
// or grant push to someone's account. Node runs this directly (`pnpm demo:seed`), so it imports
// with `.ts` extensions and uses only erasable syntax.
import { createDpopKey, type DpopKey, exchangeToken, FyrdenClient, FyrdenError } from "@fyrden/sdk";
import { ISSUE, MAIN_COMMITS, REPO_DESCRIPTION } from "../../ci/e2e/atlas-content.ts";
import { ASK, LAYERS } from "../src/atlas-stack.ts";

export const DEMO = {
  org: "demo",
  repo: "atlas",
  author: "ada",
  reviewer: "bo",
  agent: "atlas-bot",
} as const;

export const AGENT_COMMENT =
  "Noted: the 304 drops `Cache-Control`. I will keep it on the 304 in the next push to this layer.";

export interface SeedOptions {
  /** The instance's origin: fyrden-web's (or fyrden-api's), with no path. */
  readonly origin: string;
  /** An instance administrator's personal access token. Never logged. */
  readonly adminToken: string;
  readonly log: (line: string) => void;
  /**
   * Reuse an existing `ada` or `bo` that does not hold push on the demo repository
   * (`FYRDEN_DEMO_REUSE_USERS=1`): the seed sets its role to push. Without it the seed refuses.
   */
  readonly reuseUsers?: boolean;
  /**
   * Reuse an existing private demo repository (`FYRDEN_DEMO_REUSE_REPO=1`): the seed makes it
   * public, every branch and issue included. Without it the seed refuses.
   */
  readonly reuseRepo?: boolean;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

export interface Seeded {
  readonly repository: string;
  readonly pulls: readonly number[];
  readonly issue: number;
}

const notFound = (error: unknown) => error instanceof FyrdenError && error.status === 404;
const taken = (error: unknown) =>
  error instanceof FyrdenError && error.status === 409 && error.code === "handle_taken";

async function firstOf<T>(items: AsyncIterable<T>, matches: (item: T) => boolean) {
  for await (const item of items) if (matches(item)) return item;
  return undefined;
}

async function orNull<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
}

/** A user's client on a token for this run only: minted when first needed, revoked at the end. */
type Actor = () => Promise<FyrdenClient>;

export async function seedDemo({
  origin,
  adminToken,
  log,
  reuseUsers = false,
  reuseRepo = false,
  fetch,
}: SeedOptions): Promise<Seeded> {
  const baseUrl = `${origin}/api`;
  const client = (token: string, dpop?: DpopKey) =>
    new FyrdenClient({ baseUrl, token, ...(dpop && { dpop }), ...(fetch && { fetch }) });
  const admin = client(adminToken);
  const { org, repo, author, reviewer, agent } = DEMO;
  const full = `${org}/${repo}`;
  const at = { owner: org, repo };
  const cleanups: (() => Promise<unknown>)[] = [];

  const me = await admin.call("meta.whoami", {});
  if (me.type !== "user" || me.handle === null || !me.is_instance_admin)
    throw new Error("FYRDEN_ADMIN_TOKEN is not an instance administrator's token");
  const adminHandle = me.handle;
  log(`seeding ${origin} as the administrator ${adminHandle}`);

  try {
    let owned: { login: string; role: string } | undefined;
    for (let page = 1; owned === undefined; page++) {
      const orgs = await admin.call("users.orgs.list", { per_page: 100, page });
      owned = orgs.find((o) => o.login.toLowerCase() === org);
      if (orgs.length < 100) break;
    }
    if (owned === undefined) {
      try {
        await admin.call("admin.orgs.create", { login: org, admin: adminHandle });
      } catch (error) {
        if (taken(error))
          throw new Error(
            `the handle ${org} is taken by an account the administrator does not own: the demo needs it`,
          );
        throw error;
      }
      log(`created organization ${org}`);
    } else if (owned.role !== "admin")
      throw new Error(`the administrator is a member of ${org} but not its owner`);
    else log(`organization ${org} exists`);

    let repository = await orNull(admin.call("repos.get", at));
    if (repository === null) {
      repository = await admin.call("orgs.repos.create", {
        org,
        name: repo,
        description: REPO_DESCRIPTION,
      });
      log(`created repository ${full}`);
    } else if (repository.description !== REPO_DESCRIPTION)
      throw new Error(
        `${full} exists and is not the demo's (its description is not "${REPO_DESCRIPTION}"): ` +
          "the seed would make it public and grant push on it. Rename or delete it first",
      );
    else if (repository.visibility !== "public" && !reuseRepo)
      throw new Error(
        `${full} exists and is private: the seed would make it public, every branch and issue ` +
          "included. If it is the demo's (a run that stopped before making it public), run again " +
          "with FYRDEN_DEMO_REUSE_REPO=1; otherwise rename or delete it first",
      );
    else log(`repository ${full} exists`);

    const collaborator = (handle: string) =>
      firstOf(
        admin.paginate("repos.collaborators.list", { ...at, per_page: 100 }),
        (c) => c.login.toLowerCase() === handle,
      );
    for (const handle of [author, reviewer]) {
      try {
        await admin.call("admin.users.create", { handle });
        log(`created user ${handle}`);
      } catch (error) {
        if (!taken(error)) throw error;
        // The seed grants exactly push: any other role was given by someone else.
        if ((await collaborator(handle))?.permission === "push") log(`user ${handle} exists`);
        else if (reuseUsers) log(`user ${handle} exists: reusing it (FYRDEN_DEMO_REUSE_USERS=1)`);
        else
          throw new Error(
            `the user ${handle} exists and does not hold the push role the seed gives it on ` +
              `${full}, so it may be someone's account: the seed would set its role to push. If ` +
              `it is the demo's (a run that stopped after making it), run again with ` +
              `FYRDEN_DEMO_REUSE_USERS=1`,
          );
      }
    }

    if (repository.visibility !== "public") {
      await admin.call("repos.visibility.set", { ...at, visibility: "public" });
      log(`made ${full} public`);
    }

    const ids = new Map<string, string>();
    for (const handle of [author, reviewer]) {
      await admin.call("repos.collaborators.set", { ...at, username: handle, permission: "push" });
      const found = await collaborator(handle);
      if (found === undefined) throw new Error(`${handle} is not listed as a collaborator`);
      ids.set(handle, found.id);
    }
    const idOf = (handle: string) => {
      const id = ids.get(handle);
      if (id === undefined) throw new Error(`${handle} is not listed as a collaborator`);
      return id;
    };

    const actor = (handle: string): Actor => {
      let signedIn: Promise<FyrdenClient> | undefined;
      return () => {
        signedIn ??= admin
          .call("admin.tokens.create", { user_id: idOf(handle), expires_in_days: 1 })
          .then((created) => {
            const own = client(created.token);
            cleanups.push(() => own.call("users.tokens.revoke", { token_id: created.id }));
            return own;
          });
        return signedIn;
      };
    };
    const ada = actor(author);
    const bo = actor(reviewer);

    const fileAt = (path: string, ref: string) =>
      orNull(admin.call("repos.contents.get", { ...at, path, ref }));
    const tipOf = async (branch: string) =>
      (await orNull(admin.call("repos.branches.get", { ...at, branch })))?.commit.sha ?? null;
    const commit = async (
      branch: string,
      files: Readonly<Record<string, string>>,
      message: string,
    ) =>
      (await ada()).call("repos.file_commits.create", {
        ...at,
        branch,
        message,
        changes: Object.entries(files).map(([path, content]) => ({ path, content })),
      });

    const main = repository.default_branch;
    for (const { files, message } of MAIN_COMMITS) {
      const [path] = Object.keys(files);
      if (path === undefined || (await fileAt(path, main)) !== null) continue;
      await commit(main, files, message);
      log(`committed "${message}" to ${main}`);
    }

    let base = main;
    const stack: { number: number; head: string }[] = [];
    for (const layer of LAYERS) {
      if ((await tipOf(layer.branch)) === null) {
        const from = await tipOf(base);
        if (from === null) throw new Error(`${base} has no commit to branch from`);
        await (await ada()).call("repos.refs.create", {
          ...at,
          ref: `refs/heads/${layer.branch}`,
          sha: from,
        });
        log(`created branch ${layer.branch} from ${base}`);
      }
      const [path] = Object.keys(layer.files);
      if (path !== undefined && (await fileAt(path, layer.branch)) === null) {
        await commit(layer.branch, layer.files, layer.title);
        log(`committed "${layer.title}" to ${layer.branch}`);
      }
      let pull = await firstOf(
        admin.paginate("pulls.list", { ...at, state: "all", per_page: 100 }),
        (p) => p.head.ref === layer.branch,
      );
      if (pull === undefined) {
        pull = await (await ada()).call("pulls.create", {
          ...at,
          title: layer.title,
          head: layer.branch,
          base,
          body: layer.body,
        });
        log(`opened #${pull.number} ${layer.title}`);
      } else log(`#${pull.number} ${layer.title} exists`);
      stack.push({ number: pull.number, head: layer.branch });
      base = layer.branch;
    }

    const middle = stack[1];
    if (middle === undefined) throw new Error("the stack has fewer than two layers");
    const review = await firstOf(
      admin.paginate("pulls.reviews.list", { ...at, pull_number: middle.number, per_page: 100 }),
      (r) => r.user.login?.toLowerCase() === reviewer,
    );
    if (review === undefined) {
      const head = await tipOf(middle.head);
      if (head === null) throw new Error(`${middle.head} is gone`);
      await (await bo()).call("pulls.reviews.create", {
        ...at,
        pull_number: middle.number,
        commit_id: head,
        event: "REQUEST_CHANGES",
        body: ASK,
      });
      log(`${reviewer} asked for changes on #${middle.number}`);
    } else log(`${reviewer}'s review of #${middle.number} exists`);

    const comment = await firstOf(
      admin.paginate("issues.comments.list", { ...at, issue_number: middle.number, per_page: 100 }),
      (c) => c.performed_via_agent_actors.some((a) => a.login === agent),
    );
    if (comment === undefined) {
      await agentComment(ada, middle.number);
      log(`${agent} commented on #${middle.number}`);
    } else log(`${agent}'s comment on #${middle.number} exists`);

    let issue = await firstOf(
      admin.paginate("issues.list", { ...at, state: "all", type: "issues", per_page: 100 }),
      (i) => i.title === ISSUE.title,
    );
    if (issue === undefined) {
      issue = await (await bo()).call("issues.create", {
        ...at,
        title: ISSUE.title,
        body: ISSUE.body,
      });
      log(`opened issue #${issue.number}`);
    } else log(`issue #${issue.number} exists`);

    log(`done: ${origin}/${full}`);
    return { repository: full, pulls: stack.map((p) => p.number), issue: issue.number };
  } finally {
    for (const cleanup of cleanups.reverse())
      await cleanup().catch((error: unknown) =>
        log(`WARN a credential this run made was not revoked: ${describe(error)}`),
      );
  }

  /** The agent's comment, made with a token delegated to it under a grant of `owner`'s. */
  async function agentComment(owner: Actor, pullNumber: number) {
    const own = await owner();
    try {
      await own.call("agents.create", { handle: agent, display_name: "Atlas bot" });
    } catch (error) {
      if (!taken(error)) throw error;
    }
    const minted = await own.call("agents.tokens.create", { agent, expires_in_days: 1 });
    cleanups.push(() => own.call("agents.tokens.revoke", { agent, token_id: minted.id }));
    const grant = await own.call("grants.create", {
      agent,
      scopes: ["metadata:read", "pull_requests:write"],
      repositories: [full],
      expires_in_days: 1,
    });
    cleanups.push(() => own.call("grants.revoke", { grant_id: grant.id }));
    const key = await createDpopKey();
    const delegated = await exchangeToken(
      origin,
      { subjectToken: minted.token, grantId: grant.id },
      { dpop: key, signal: AbortSignal.timeout(30_000), ...(fetch && { fetch }) },
    );
    await client(delegated.access_token, key).call("issues.comments.create", {
      ...at,
      issue_number: pullNumber,
      body: AGENT_COMMENT,
    });
  }
}

/** An error as the seed reports it: a refusal's status, code and detail, never a request's headers. */
export function describe(error: unknown): string {
  if (error instanceof FyrdenError) return `${error.status} ${error.code}: ${error.detail}`;
  return error instanceof Error ? error.message : String(error);
}

/** `url` as a bare origin: https, or http on a loopback host; no path, query or credentials. */
export function originOf(url: string | undefined): string | null {
  if (url === undefined || url === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  const scheme = parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback);
  const bare =
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.search === "" &&
    parsed.hash === "" &&
    (parsed.pathname === "/" || parsed.pathname === "");
  return scheme && bare ? parsed.origin : null;
}
