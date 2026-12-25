import { type OperationDef, registry } from "@fyrden/api-contract";
import { type MarkdownTwin, markdownTwinOf, twinPage } from "@fyrden/api-contract/markdown-twins";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { admitAnonymous, clientIpOf } from "../anonymous/access.js";
import { ANONYMOUS_HANDLERS } from "../anonymous/operations.js";
import { NO_STORE } from "../http/cache.js";
import { problem, problemResponse } from "../http/problem.js";
import { type AuthVariables, requireAuth } from "../middleware/auth.js";
import { executeAnonymousOperation, executeOperation, type OpResult } from "../ops/execute.js";
import { anonymousContext, anonymousRequest, opContext, operationHandler } from "../rest/mount.js";
import {
  type Comment,
  type Conversation,
  type IssueView,
  issueMarkdown,
  llmsText,
  type Pinned,
  type PullView,
  pullMarkdown,
  type RepoSummary,
  type RepoView,
  type RootEntry,
  repoMarkdown,
  repoPage,
  TWIN_COMMENTS,
  TWIN_ROOT_ENTRIES,
} from "./render.js";

type AppEnv = { Bindings: Env; Variables: AuthVariables };
type AppContext = Context<AppEnv>;

type Kind = MarkdownTwin["kind"];

function operation(id: string): OperationDef {
  const op = (registry as readonly OperationDef[]).find((o) => o.id === id);
  if (!op) throw new Error(`${id} is not registered`);
  return op;
}

const OPS = {
  repo: operation("repos.get"),
  branch: operation("repos.branches.get"),
  root: operation("repos.contents.root"),
  readme: operation("repos.readme.get"),
  issue: operation("issues.get"),
  pull: operation("pulls.get"),
  comments: operation("issues.comments.list"),
};

class Refused {
  constructor(readonly result: Extract<OpResult, { ok: false }>) {}
}

async function run<T>(
  c: AppContext,
  op: OperationDef,
  input: Record<string, unknown>,
  options: { readonly publicRead?: false } = {},
): Promise<T> {
  const result = await executeOperation(op, operationHandler(op), opContext(c), input, options);
  if (!result.ok) throw new Refused(result);
  return result.output as T;
}

const isNotFound = (error: unknown) =>
  error instanceof Refused && error.result.problem.status === 404;
const isScopeRefusal = (error: unknown) =>
  error instanceof Refused &&
  error.result.problem.status === 403 &&
  error.result.problem.code === "missing_permission";

const summary = (output: RepoSummary): RepoSummary => ({
  full_name: output.full_name,
  owner: output.owner,
  name: output.name,
  description: output.description,
  default_branch: output.default_branch,
  visibility: output.visibility,
});

function utf8Text(base64: string): string | undefined {
  const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The default branch at one commit, for a caller with a role on the
 * repository: each read refuses a reader only by its being public
 * (`publicRead: false`), whose twin shows what anonymous `repos.get` does.
 * Undefined for that reader and an empty repository.
 */
async function pinnedOf(c: AppContext, repo: RepoSummary): Promise<Pinned | undefined> {
  const at = { owner: repo.owner, repo: repo.name };
  const roleOnly = { publicRead: false } as const;
  let sha: string;
  try {
    sha = (
      await run<{ commit: { sha: string } }>(
        c,
        OPS.branch,
        { ...at, branch: repo.default_branch },
        roleOnly,
      )
    ).commit.sha;
  } catch (error) {
    // The summary repos.get authorized stands for a reader whose token may not read contents.
    if (isNotFound(error) || isScopeRefusal(error)) return undefined;
    throw error;
  }
  const root = await run<{ entries: RootEntry[]; next_cursor: string | null }>(
    c,
    OPS.root,
    { ...at, ref: sha, per_page: TWIN_ROOT_ENTRIES },
    roleOnly,
  );
  const readme = await run<{ type: string; path: string; encoding?: string; content?: string }>(
    c,
    OPS.readme,
    { ...at, ref: sha },
    roleOnly,
  ).catch((error: unknown) => {
    if (isNotFound(error)) return undefined;
    throw error;
  });
  const file = readme?.type === "file" ? readme : undefined;
  const text =
    file?.encoding === "base64" && file.content !== undefined ? utf8Text(file.content) : undefined;
  // Too large to come inline (`encoding: none`): named, with a link, rather than left out.
  const tooLarge = file?.encoding === "none";
  return {
    sha,
    entries: root.entries.map(({ type, path }) => ({ type, path })),
    more: root.next_cursor !== null,
    ...(file && (text !== undefined || tooLarge) && { readme: { path: file.path, text } }),
  };
}

async function conversationOf(c: AppContext, twin: MarkdownTwin): Promise<Conversation> {
  const { owner, repo, number } = twin;
  const page = await run<{ comments: Comment[]; next_cursor: string | null }>(c, OPS.comments, {
    owner,
    repo,
    issue_number: number,
    per_page: TWIN_COMMENTS,
  });
  return { comments: page.comments, more: page.next_cursor !== null };
}

const origin = (c: AppContext) => new URL(c.req.url).origin;

function answer(c: AppContext, kind: Kind, text: string, page: string): Response {
  return c.body(text, 200, {
    "Content-Type": kind === "llms" ? "text/plain; charset=utf-8" : "text/markdown; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    Link: `<${page}>; rel="alternate"; type="text/html"`,
  });
}

function repoAnswer(c: AppContext, kind: "repo" | "llms", view: RepoView): Response {
  return answer(
    c,
    kind,
    kind === "llms" ? llmsText(view) : repoMarkdown(view),
    repoPage(view.origin, view.repo),
  );
}

const tokenTwin = async (c: AppContext, twin: MarkdownTwin): Promise<Response> => {
  const { owner, repo, number } = twin;
  try {
    if (twin.kind === "repo" || twin.kind === "llms") {
      const found = summary(await run<RepoSummary>(c, OPS.repo, { owner, repo }));
      const pinned = await pinnedOf(c, found);
      return repoAnswer(c, twin.kind, {
        origin: origin(c),
        repo: found,
        ...(pinned && { pinned }),
      });
    }
    const page = twinPage(origin(c), twin);
    if (twin.kind === "issue") {
      const issue = await run<IssueView>(c, OPS.issue, { owner, repo, issue_number: number });
      // A pull request's number: its own twin, as its page redirects (issues.get let the caller see it).
      if (issue.pull_request) return c.redirect(pullTwin(c, twin), 302);
      return answer(c, twin.kind, issueMarkdown(issue, page, await conversationOf(c, twin)), page);
    }
    const pull = await run<PullView>(c, OPS.pull, { owner, repo, pull_number: number });
    return answer(c, twin.kind, pullMarkdown(pull, page, await conversationOf(c, twin)), page);
  } catch (error) {
    if (error instanceof Refused) return problemResponse(c, error.result.problem);
    throw error;
  }
};

function pullTwin(c: AppContext, twin: MarkdownTwin): string {
  const page = twinPage(origin(c), { ...twin, kind: "pull" });
  if (twin.form === "suffix") return `${page}.md`;
  return new URL(c.req.url).searchParams.get("format") === "markdown"
    ? `${page}?format=markdown`
    : page;
}

const getRepoAnonymously = ANONYMOUS_HANDLERS["repos.get"];

/**
 * A twin for a request with no credential where the deployment serves
 * anonymous reads (as REST's `anonymousRequest`), after its address's limit
 * and before any storage read: the repository's from anonymous `repos.get`
 * alone; an issue's or pull request's never, answered as a missing
 * repository's. Undefined for any other request, which `requireAuth` takes.
 */
async function anonymousTwin(c: AppContext, twin: MarkdownTwin): Promise<Response | undefined> {
  if (!anonymousRequest(c)) return undefined;
  const clientIp = clientIpOf(c);
  if (clientIp === undefined) return undefined;
  if (!(await admitAnonymous(c.env, clientIp)))
    return problem(c, 429, "rate_limited", "Too many requests from this address.", {
      "Retry-After": "60",
    });
  const { owner, repo } = twin;
  if (twin.kind === "issue" || twin.kind === "pull")
    return problem(c, 404, "repo_not_found", `No repository ${owner}/${repo} was found.`);
  const result = await executeAnonymousOperation(
    OPS.repo,
    getRepoAnonymously,
    anonymousContext(c, clientIp),
    { owner, repo },
  );
  if (!result.ok) return problemResponse(c, result.problem);
  return repoAnswer(c, twin.kind, {
    origin: origin(c),
    repo: summary(result.output as RepoSummary),
  });
}

const authenticate = requireAuth("by-method", "api");

async function serveTwin(c: AppContext, twin: MarkdownTwin): Promise<Response> {
  const served = await anonymousTwin(c, twin);
  if (served) return served;
  let answer: Response | undefined;
  const refused = await authenticate(c, async () => {
    answer = await tokenTwin(c, twin);
  });
  return refused ?? answer ?? c.res;
}

/** Every twin's answer, a refusal or a failure too, varies with `Accept` and is kept by no cache. */
const twinHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!markdownTwinOf(c.req.raw)) return next();
  await next();
  c.res.headers.set("Vary", "Accept");
  for (const [name, value] of Object.entries(NO_STORE)) c.res.headers.set(name, value);
};

/**
 * A repository's `llms.txt` and the Markdown twins of its page, an issue's
 * and a pull request's, at the pages' own URLs (fyrden-web forwards those
 * requests unchanged, so a DPoP proof's `htu` is the URL the client used).
 * A path is a twin's where its page's would be (markdownTwinOf), so this
 * mounts before any route a valid owner and repository could shadow. Each
 * is built from registry operations' answers through the executor, so
 * their authorization and redaction are the operations' own. Any other
 * request goes on to the routes after.
 */
export function mountMarkdown(app: Hono<AppEnv>): void {
  app.get("/*", twinHeaders, async (c, next) => {
    const twin = markdownTwinOf(c.req.raw);
    if (!twin) return next();
    return serveTwin(c, twin);
  });
}
