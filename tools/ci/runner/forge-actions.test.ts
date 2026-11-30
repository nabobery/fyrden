// Actions stored on this forge through the pinned gitea/runner (RUNNER_VERSION) against
// fyrden-api under `wrangler dev`. Cases after an action repository is unshared are printed,
// never asserted.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { mentionsToken } from "@fyrden/domain";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import {
  type Account,
  eventually,
  type Forge,
  Git,
  queryDirectory,
  type StoredRun,
  startForge,
  storedRuns,
} from "../e2e/forge.js";
import { hostArch, runnerBinary, runnerVersion } from "./binary.js";

const VERSION = runnerVersion(process.env.RUNNER_VERSION);
const LINUX = process.platform === "linux";
const HOST = LINUX ? "127.0.0.1" : "host.docker.internal";
/** The job image, as in runner.test.ts (pinned there with its source). */
const IMAGE =
  "node:24-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
const LABEL = `ubuntu-latest:docker://${IMAGE}`;
/** Where the runner itself runs: it clones forge actions with `git` (runner.test.ts pins it). */
const RUNNER_IMAGE =
  "buildpack-deps:bookworm-scm@sha256:c1074fbc2283024832adb97a9dab3f7717bbbb49e606cd00ccbfcdcb4ca92c8d";
const seam = join(import.meta.dirname, "../e2e/fixtures/run-seam/wrangler.jsonc");

const nonce = randomBytes(4).toString("hex");
const PREFIX = `forge-${nonce}`;
const MARK = `forge action ran ${nonce}`;
const BRANCH = "topic";

interface Exit {
  code: number | null;
  output: string;
}

function exec(
  command: string,
  args: readonly string[],
  onLine?: (line: string) => void,
  signal?: AbortSignal,
) {
  return new Promise<Exit>((done, fail) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...(signal && { signal }),
    });
    let output = "";
    let partial = "";
    const take = (chunk: Buffer) => {
      output += chunk;
      partial += chunk;
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) onLine?.(line);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (error) => (error.name === "AbortError" ? undefined : fail(error)));
    child.on("close", (code) => {
      if (partial) onLine?.(partial);
      done({ code, output });
    });
  });
}

const docker = (args: readonly string[]) => exec("docker", args);
const shown = (text: string) =>
  text
    .split("\n")
    .map((line) => (mentionsToken(line) ? "[a line naming a token, left out]" : line))
    .join("\n");
const note = (text: string) => process.stderr.write(`[forge actions ${VERSION}] ${text}\n`);

let forge: Forge;
let owner: Account;
let git: Git;
let org = "";
let away = "";
let binary = "";
const ids = new Map<string, string>();
const works = new Map<string, string>();
let toolsSha = "";
let nestedSha = "";

/**
 * Stands in for github.com through the runner's `github_mirror`, which replaces
 * `https://github.com` for short forms (the runner's example configuration, both pins): every
 * path asked is recorded and answered 404, so no job reaches the network.
 */
const mirror = { requests: [] as string[], url: "", close: async () => {} };

async function startMirror(): Promise<void> {
  const server = createServer((request, response) => {
    mirror.requests.push(request.url ?? "");
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the mirror has no port");
  mirror.url = `http://${HOST}:${address.port}`;
  mirror.close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
}

interface Runner {
  readonly name: string;
  readonly data: string;
}
let shared: Runner;
let dedicated: Runner;
const runners: Runner[] = [];

function runnerConfig(): string {
  return [
    "log:",
    "  level: info",
    "runner:",
    "  file: /data/.runner",
    "  capacity: 1",
    "  timeout: 10m",
    `  github_mirror: ${mirror.url}`,
    "  labels:",
    `    - "${LABEL}"`,
    "cache:",
    "  enabled: false",
    "container:",
    ...(LINUX ? ["  network: host"] : []),
    "  force_pull: false",
    // The action cache directory is `host.workdir_parent` (`ActionCacheDir`, both pins).
    "host:",
    "  workdir_parent: /data/act",
    "",
  ].join("\n");
}

function runnerArgs(
  runner: Runner,
  name: string,
  extra: readonly string[],
  command: string[],
  verb: "run" | "create" = "run",
) {
  return [
    verb,
    ...(verb === "run" ? ["--rm"] : []),
    "--name",
    name,
    ...(LINUX ? ["--network", "host"] : []),
    "-v",
    `${binary}:/usr/local/bin/gitea-runner:ro`,
    "-v",
    `${runner.data}:/data`,
    "-w",
    "/tmp",
    ...extra,
    RUNNER_IMAGE,
    "gitea-runner",
    "-c",
    "/data/config.yaml",
    ...command,
  ];
}

async function register(role: string, repos: readonly string[]): Promise<Runner> {
  const made = {
    name: `fyrden-${PREFIX}-${role}`,
    data: await mkdtemp(join(tmpdir(), "fyrden-forge-actions-")),
  };
  runners.push(made);
  await writeFile(join(made.data, "config.yaml"), runnerConfig());
  const { token } = await owner.api.call("orgs.runners.registration_tokens.create", {
    org,
    repository_access: "selected",
    selected_repository_ids: repos.map((r) => ids.get(r) as string),
  });
  const registered = await docker(
    runnerArgs(
      made,
      `${made.name}-register`,
      [],
      [
        "register",
        "--no-interactive",
        "--instance",
        `http://${HOST}:${forge.port}`,
        "--token",
        token,
        "--name",
        made.name,
        "--labels",
        LABEL,
      ],
    ),
  );
  expect(registered.code, shown(registered.output)).toBe(0);
  return made;
}

function daemon(runner: Runner, signal: AbortSignal): Promise<Exit> {
  signal.throwIfAborted();
  const creation = docker(
    runnerArgs(
      runner,
      runner.name,
      ["-v", "/var/run/docker.sock:/var/run/docker.sock"],
      ["daemon", "--once"],
      "create",
    ),
  );
  const attached = new AbortController();
  let started: Promise<Exit> | undefined;
  onTestFinished(async () => {
    await creation;
    const gone = await docker(["rm", "-f", runner.name]);
    attached.abort();
    await started;
    expect(gone.code === 0 || /no such container/i.test(gone.output), gone.output).toBe(true);
  });
  return (async () => {
    const created = await creation;
    expect(created.code, created.output).toBe(0);
    signal.throwIfAborted();
    started = exec(
      "docker",
      ["start", "-a", runner.name],
      (line) => note(shown(line).slice(0, 2000)),
      attached.signal,
    );
    const exit = await started;
    const done = await docker(["rm", runner.name]);
    expect(done.code === 0 || /no such container/i.test(done.output), done.output).toBe(true);
    return exit;
  })();
}

async function ran(runner: Runner, exit: Promise<Exit>): Promise<void> {
  const done = await exit;
  expect(done.code, `${runner.name}: ${shown(done.output).slice(-20_000)}`).toBe(0);
}

async function emptyCache(runner: Runner): Promise<void> {
  const emptied = await docker([
    "run",
    "--rm",
    "-v",
    `${runner.data}:/data`,
    RUNNER_IMAGE,
    "sh",
    "-c",
    "rm -rf /data/act",
  ]);
  expect(emptied.code, emptied.output).toBe(0);
}

async function cachedTrees(runner: Runner): Promise<number> {
  const listed = await docker([
    "run",
    "--rm",
    "-v",
    `${runner.data}:/data`,
    RUNNER_IMAGE,
    "sh",
    "-c",
    "ls -1 /data/act 2>/dev/null | wc -l",
  ]);
  expect(listed.code, listed.output).toBe(0);
  return Number(listed.output.trim());
}

async function newRepo(name: string, files: Record<string, string>): Promise<string> {
  const made = await owner.api.call("orgs.repos.create", { org, name });
  ids.set(name, made.id);
  const work = join(forge.scratch, name);
  works.set(name, work);
  await git.ok(["init", "-q", "-b", "main", work]);
  await git.ok(["remote", "add", "origin", git.url(org, name)], work);
  const sha = await git.commit(work, files, "first");
  await git.ok(["push", "-q", "origin", "main"], work);
  return sha;
}

async function share(repo: string, access: "none" | "organization"): Promise<void> {
  await owner.api.call("repos.actions.access.set", { owner: org, repo, access_level: access });
}

const ACTION = [
  "name: forge action",
  "inputs:",
  "  who:",
  "    required: true",
  "runs:",
  "  using: composite",
  "  steps:",
  `    - run: echo "${MARK} for $WHO"`,
  "      shell: bash",
  "      env:",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: an action expression, as plain text
  "        WHO: ${{ inputs.who }}",
  "",
].join("\n");

function workflow(name: string, jobs: Record<string, readonly string[]>): string {
  return [
    `name: ${PREFIX}-${name}`,
    "on: push",
    "jobs:",
    ...Object.entries(jobs).flatMap(([job, steps]) => [
      `  ${job}:`,
      "    runs-on: ubuntu-latest",
      "    steps:",
      ...steps,
    ]),
    "",
  ].join("\n");
}

const uses = (ref: string, who: string) => [
  `      - uses: ${ref}`,
  "        with:",
  `          who: ${who}`,
];

async function triggered(repo: string, sha: string): Promise<StoredRun> {
  const found = await eventually(`a push run of ${org}/${repo} at ${sha}`, async () => {
    const runs = (await storedRuns(forge, ids.get(repo) as string)).filter((r) => r.sha === sha);
    return runs.length > 0 ? runs : undefined;
  });
  expect(found).toHaveLength(1);
  return found[0] as StoredRun;
}

async function pushWorkflow(repo: string, source: string, jobs = 1): Promise<string> {
  const work = works.get(repo) as string;
  const sha = await git.commit(work, { ".github/workflows/ci.yml": source }, `workflow ${repo}`);
  await git.ok(["push", "-q", "origin", "main"], work);
  const { runId } = await triggered(repo, sha);
  await eventually(`the jobs of ${repo}'s run ${runId} pending`, async () => {
    const { results } = await queryDirectory(
      forge,
      "SELECT job_id FROM ci_pending_jobs WHERE run_id = ?",
      [runId],
    );
    return results.length === jobs ? results : undefined;
  });
  return runId;
}

async function completed(repo: string, runId: string) {
  const run = await eventually(
    `${repo}'s run ${runId} completed`,
    async () => {
      const r = await owner.api.call("actions.runs.get", { owner: org, repo, run_id: runId });
      return r.status === "completed" ? r : undefined;
    },
    { timeoutMs: 120_000 },
  );
  const { jobs } = await owner.api.call("actions.runs.jobs.list", {
    owner: org,
    repo,
    run_id: runId,
  });
  return { run, jobs };
}

async function logText(repo: string, runId: string, jobId: number): Promise<string> {
  await eventually(`job ${jobId}'s log complete`, async () => {
    const { jobs } = await owner.api.call("actions.runs.jobs.list", {
      owner: org,
      repo,
      run_id: runId,
    });
    return jobs.find((j) => j.id === jobId)?.log_complete === true ? true : undefined;
  });
  let text = "";
  let next: string | undefined =
    `${forge.origin}/api/v3/repos/${org}/${repo}/actions/runs/${runId}/jobs/${jobId}/logs`;
  while (next !== undefined) {
    const page: Response = await fetch(next, {
      headers: { Authorization: `Bearer ${owner.token}` },
    });
    expect(page.status).toBe(200);
    text += await page.text();
    next = /^<([^>]+)>; rel="next"$/.exec(page.headers.get("Link") ?? "")?.[1];
  }
  return text;
}

interface Forwarded {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly status: number | null;
}

async function forwarded(): Promise<Forwarded[]> {
  const res = await fetch(`${forge.origin}/__runs/forwarded`);
  expect(res.status).toBe(200);
  return (await res.json()) as Forwarded[];
}

async function repoRequests(repo: string, from: number, account = org): Promise<Forwarded[]> {
  const under = new RegExp(`^/${account}/${repo}(\\.git)?/`, "i");
  return (await forwarded()).slice(from).filter((r) => under.test(r.path));
}

const mark = async () => (await forwarded()).length;

const sequence = (requests: readonly Forwarded[]) =>
  requests.map((r) => `${r.method} ${r.path.replace(`/${org}/`, "/")} ${r.status}`);

const INFO_REFS = "GET info/refs 200";
const UPLOAD_PACK = "POST git-upload-pack 200";
/** The git requests after the archive request, as measured with both pins. */
const BY_COMMIT = [INFO_REFS, UPLOAD_PACK];
const BY_TAG = [INFO_REFS, UPLOAD_PACK, UPLOAD_PACK];
// A full ref: the runner clones the default branch, then fetches the ref.
const BY_REF = [
  INFO_REFS,
  UPLOAD_PACK,
  UPLOAD_PACK,
  INFO_REFS,
  UPLOAD_PACK,
  UPLOAD_PACK,
  UPLOAD_PACK,
];

/**
 * One uncached fetch: the archive request answered 404, which the runner does not retry
 * (`downloadArchiveOnce` in `fetch_action.go`, both pins), then `git`; never more Worker requests
 * than a reservation charges for one.
 */
async function oneFetch(
  what: string,
  repo: string,
  ref: string,
  requests: readonly Forwarded[],
  git: readonly string[],
): Promise<void> {
  note(`measured, ${what}: ${requests.length} Worker requests: ${sequence(requests).join("; ")}`);
  expect(sequence(requests), what).toEqual([
    `GET /${repo}/archive/${ref}.tar.gz 404`,
    ...git.map((line) => line.replace(" ", ` /${repo}/`)),
  ]);
  expect(requests.length, what).toBeLessThanOrEqual(await chargedPerFetch());
}

/**
 * The Worker requests `ciJobPrice` adds for one forge fetch, loaded at run time: a static import
 * would bring the Workers types into this package's typecheck.
 */
async function chargedPerFetch(): Promise<number> {
  const budget = (await import(
    pathToFileURL(join(import.meta.dirname, "../../../apps/api/src/ci/budget.ts")).href
  )) as {
    ciJobPrice(minutes: number, forgeFetches: number): { fixed: { worker_requests: number } };
  };
  return (
    budget.ciJobPrice(10, 1).fixed.worker_requests - budget.ciJobPrice(10, 0).fixed.worker_requests
  );
}

async function runActions(runId: string): Promise<{ steps: Record<string, unknown> }[]> {
  const dir = join(forge.scratch, "state", "v3", "do", "fyrden-api-RunDO");
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sqlite"))) {
    const db = new DatabaseSync(join(dir, file), { readOnly: true, timeout: 10_000 });
    try {
      const row = db.prepare("SELECT run_id FROM runs").get() as { run_id: string } | undefined;
      if (row?.run_id !== runId) continue;
      return (
        db.prepare("SELECT actions FROM run_instances WHERE actions IS NOT NULL").all() as {
          actions: string;
        }[]
      ).map((r) => JSON.parse(r.actions) as { steps: Record<string, unknown> });
    } catch (error) {
      if (!/no such table: runs/.test(String(error))) throw error;
    } finally {
      db.close();
    }
  }
  throw new Error(`no run object database for ${runId}`);
}

async function jobsOf(repo: string, runId: string) {
  return (await owner.api.call("actions.runs.jobs.list", { owner: org, repo, run_id: runId })).jobs;
}

async function cleanUp(): Promise<void> {
  for (const runner of runners)
    for (const name of [runner.name, `${runner.name}-register`])
      await docker(["rm", "-f", name]).catch(() => undefined);
  const filter = `name=WORKFLOW-${PREFIX}`;
  const [containers, networks, volumes] = await Promise.all([
    docker(["ps", "-aq", "--filter", filter]),
    docker(["network", "ls", "-q", "--filter", filter]),
    docker(["volume", "ls", "-q", "--filter", filter]),
  ]);
  const list = (exit: Exit) => exit.output.split("\n").filter((id) => /^[0-9a-zA-Z_.-]+$/.test(id));
  if (list(containers).length) await docker(["rm", "-f", ...list(containers)]);
  if (list(networks).length) await docker(["network", "rm", ...list(networks)]);
  if (list(volumes).length) await docker(["volume", "rm", "-f", ...list(volumes)]);
  for (const runner of runners) {
    await emptyCache(runner).catch(() => undefined);
    await rm(runner.data, { recursive: true, force: true });
  }
  await mirror.close();
}

const CONSUMERS = ["scope", "peer", "sibling", "warm", "observer", "bound", "sentinel"];

beforeAll(async () => {
  binary = await runnerBinary(VERSION, hostArch());
  for (const image of [IMAGE, RUNNER_IMAGE])
    if ((await docker(["image", "inspect", image])).code !== 0) {
      note(`pulling ${image}`);
      const pulled = await docker(["pull", image]);
      expect(pulled.code, pulled.output).toBe(0);
    }
  await startMirror();
  forge = await startForge("forge-actions", {
    primary: seam,
    vars: { FYRDEN_CI_RUNNERS: "on", FYRDEN_CI_MAX_JOB_MINUTES: "10" },
  });
  owner = await forge.user(`fa${nonce}`);
  org = `faorg${nonce}`;
  away = `faaway${nonce}`;
  await forge.admin.api.call("admin.orgs.create", { login: org, admin: owner.handle });
  await forge.admin.api.call("admin.orgs.create", { login: away, admin: owner.handle });
  git = new Git(forge, owner);

  toolsSha = await newRepo("tools", { "action.yml": ACTION });
  const tools = works.get("tools") as string;
  await git.ok(["tag", "v1"], tools);
  await git.ok(["push", "-q", "origin", "v1", `main:${BRANCH}`], tools);
  nestedSha = await newRepo("nested", {
    "action.yml": [
      "name: nested",
      "runs:",
      "  using: composite",
      "  steps:",
      `    - uses: self:${org}/tools@${toolsSha}`,
      "      with:",
      "        who: nested",
      "",
    ].join("\n"),
  });
  await share("nested", "organization");
  for (const name of ["renamed", "moved", "removed"]) {
    await newRepo(name, { "action.yml": ACTION });
    await git.ok(["tag", "v1"], works.get(name) as string);
    await git.ok(["push", "-q", "origin", "v1"], works.get(name) as string);
    await share(name, "organization");
  }
  for (const name of CONSUMERS) await newRepo(name, { "README.md": `${name}\n` });

  shared = await register("shared", ["tools", ...CONSUMERS]);
  dedicated = await register("dedicated", ["tools"]);
}, 300_000);

afterAll(async () => {
  await cleanUp();
  await forge?.stop();
}, 120_000);

describe(`gitea/runner ${VERSION}: actions stored on the forge`, () => {
  it("runs an unshared repository's own action only on a runner selected for it alone, by tag, full commit and full ref", async ({
    signal,
  }) => {
    await share("tools", "none");
    await emptyCache(dedicated);
    const refs = { tag: "v1", commit: toolsSha, ref: `refs/heads/${BRANCH}` } as const;
    const expected = { tag: BY_TAG, commit: BY_COMMIT, ref: BY_REF } as const;
    const own = await pushWorkflow(
      "tools",
      workflow(
        "own",
        Object.fromEntries(
          Object.entries(refs).map(([job, ref]) => [job, uses(`${org}/tools@${ref}`, job)]),
        ),
      ),
      3,
    );
    const wide = daemon(shared, signal);
    await eventually("the shared runner left each job to a dedicated runner", async () => {
      const { results } = await queryDirectory(
        forge,
        "SELECT dedicated_until FROM ci_pending_jobs WHERE run_id = ?",
        [own],
      );
      return results.length === 3 && results.every((r) => r.dedicated_until) ? results : undefined;
    });
    expect((await jobsOf("tools", own)).map((j) => [j.status, j.waiting_for])).toEqual(
      Object.keys(refs).map(() => ["queued", "dedicated_runner"]),
    );

    const before = await mark();
    const mirrored = mirror.requests.length;
    const other = await pushWorkflow(
      "scope",
      workflow("other", { other: uses(`${org}/tools@${toolsSha}`, "scope") }),
    );
    await ran(shared, wide);
    expect((await completed("scope", other)).run.conclusion).toBe("failure");
    expect(await repoRequests("tools", before)).toEqual([]);
    expect(mirror.requests.slice(mirrored).some((p) => p.startsWith(`/${org}/tools`))).toBe(true);
    const { bindings } = await owner.api.call("repos.actions.bindings.list", {
      owner: org,
      repo: "scope",
    });
    expect(bindings).toMatchObject([{ owner: org, name: "tools", source: "github" }]);
    const resolved = await runActions(other);
    expect(resolved.map((t) => Object.values(t.steps))).toEqual([["github"]]);
    expect((await jobsOf("tools", own)).map((j) => j.status)).toEqual([
      "queued",
      "queued",
      "queued",
    ]);

    for (let task = 0; task < 3; task++) {
      const start = await mark();
      await ran(dedicated, daemon(dedicated, signal));
      const requests = await repoRequests("tools", start);
      const job = (Object.keys(refs) as (keyof typeof refs)[]).find((key) =>
        requests[0]?.path.endsWith(`/archive/${refs[key]}.tar.gz`),
      );
      if (!job) throw new Error(`no fetch of a known ref: ${sequence(requests).join("; ")}`);
      await oneFetch(`by ${job}, cold`, "tools", refs[job], requests, expected[job]);
    }
    const { run, jobs } = await completed("tools", own);
    expect(run.conclusion).toBe("success");
    for (const job of jobs) {
      const log = await logText("tools", own, job.id);
      expect(job.conclusion, shown(log)).toBe("success");
      expect(log).toContain(`${MARK} for ${job.name}`);
    }
    expect(await cachedTrees(dedicated)).toBeGreaterThan(0);
  });

  it("fetches a shared action on a shared runner, and serves its cached tree to a sibling's nested self: reference", async ({
    signal,
  }) => {
    await share("tools", "organization");
    await emptyCache(shared);
    const fetchedAt = await mark();
    const peer = await pushWorkflow(
      "peer",
      workflow("peer", { peer: uses(`${org}/tools@${toolsSha}`, "peer") }),
    );
    await ran(shared, daemon(shared, signal));
    const peerRun = await completed("peer", peer);
    const peerLog = await logText("peer", peer, peerRun.jobs[0]?.id as number);
    expect(peerRun.run.conclusion, shown(peerLog)).toBe("success");
    expect(peerLog).toContain(`${MARK} for peer`);
    await oneFetch(
      "by commit, cold, shared runner",
      "tools",
      toolsSha,
      await repoRequests("tools", fetchedAt),
      BY_COMMIT,
    );

    const nestedAt = await mark();
    const sibling = await pushWorkflow(
      "sibling",
      workflow("nested", { nested: [`      - uses: ${org}/nested@${nestedSha}`] }),
    );
    await ran(shared, daemon(shared, signal));
    const nestedRun = await completed("sibling", sibling);
    const nestedLog = await logText("sibling", sibling, nestedRun.jobs[0]?.id as number);
    expect(nestedRun.run.conclusion, shown(nestedLog)).toBe("success");
    expect(nestedLog).toContain(`${MARK} for nested`);
    expect(await repoRequests("tools", nestedAt)).toEqual([]);
    await oneFetch(
      "nested's composite by commit, cold",
      "nested",
      nestedSha,
      await repoRequests("nested", nestedAt),
      BY_COMMIT,
    );
  });

  it("records what a nested self: reference reads after the action is unshared, purged, shared again and granted", async ({
    signal,
  }) => {
    await share("tools", "organization");
    await emptyCache(shared);
    const warm = await pushWorkflow(
      "warm",
      workflow("warm", { warm: uses(`${org}/tools@${toolsSha}`, "warm") }),
    );
    await ran(shared, daemon(shared, signal));
    expect((await completed("warm", warm)).run.conclusion).toBe("success");

    const observe = async (label: string, repo: string, steps: string[] = []) => {
      const at = await mark();
      const runId = await pushWorkflow(
        repo,
        workflow(`nested-${label}`, {
          nested: [...steps, `      - uses: ${org}/nested@${nestedSha}`],
        }),
      );
      await ran(shared, daemon(shared, signal));
      const { run, jobs } = await completed(repo, runId);
      const log = await logText(repo, runId, jobs[0]?.id as number);
      note(
        `observed, ${label}: run ${run.conclusion}; ran the action: ${log.includes(`${MARK} for nested`)}; ` +
          `tools: ${sequence(await repoRequests("tools", at)).join("; ")}`,
      );
    };
    await share("tools", "none");
    await observe("unshared, cached", "observer");
    await emptyCache(shared);
    await observe("unshared, purged", "observer");
    await share("tools", "organization");
    await observe("shared, nothing cached", "observer");
    await emptyCache(shared);
    await observe("granted, nothing cached", "warm", uses(`${org}/tools@v1`, "granted"));
  });

  it("fails a job whose forge action was renamed, moved to another account or deleted, fetching nothing", async ({
    signal,
  }) => {
    const actions = ["renamed", "moved", "removed"] as const;
    const bind = await pushWorkflow(
      "bound",
      workflow("bind", { bind: actions.flatMap((name) => uses(`${org}/${name}@v1`, name)) }),
    );
    await ran(shared, daemon(shared, signal));
    expect((await completed("bound", bind)).run.conclusion).toBe("success");
    const { bindings } = await owner.api.call("repos.actions.bindings.list", {
      owner: org,
      repo: "bound",
    });
    expect(bindings.map((b) => [b.name, b.source])).toEqual([
      ["moved", "forge"],
      ["removed", "forge"],
      ["renamed", "forge"],
    ]);

    await owner.api.call("repos.update", { owner: org, repo: "renamed", name: "renamed-later" });
    await owner.api.call("repos.transfer", { owner: org, repo: "moved", new_owner: away });
    await eventually("the transfer landed", async () => {
      const repo = await owner.api
        .call("repos.get", { owner: away, repo: "moved" })
        .catch(() => undefined);
      return repo?.owner === away ? repo : undefined;
    });
    await owner.api.call("repos.delete", { owner: org, repo: "removed" });
    await eventually("the deletion settled", async () => {
      const { results } = await queryDirectory(forge, "SELECT state FROM repos WHERE id = ?", [
        ids.get("removed") as string,
      ]);
      return results[0]?.state === "deleted" ? results : undefined;
    });

    const at = await mark();
    const mirrored = mirror.requests.length;
    const gone = await pushWorkflow(
      "bound",
      workflow(
        "gone",
        Object.fromEntries(actions.map((name) => [name, uses(`${org}/${name}@v1`, name)])),
      ),
      3,
    );
    const sentinel = await pushWorkflow(
      "sentinel",
      workflow("sentinel", { sentinel: ['      - run: echo "sentinel"'] }),
    );
    await ran(shared, daemon(shared, signal));
    expect((await completed("sentinel", sentinel)).run.conclusion).toBe("success");
    const { run, jobs } = await completed("bound", gone);
    expect(run.conclusion).toBe("failure");
    for (const name of actions) {
      const job = jobs.find((j) => j.name === name);
      expect(job?.conclusion, name).toBe("failure");
      expect(job?.error ?? "", name).toContain(`action_unavailable: \`${org}/${name}\``);
      expect(job?.steps, name).toEqual([]);
    }
    for (const name of ["renamed", "renamed-later", "moved", "removed"])
      expect(await repoRequests(name, at), name).toEqual([]);
    expect(await repoRequests("moved", at, away)).toEqual([]);
    expect(mirror.requests.slice(mirrored)).toEqual([]);
    const resolved = await runActions(gone);
    expect(resolved).toHaveLength(3);
    for (const task of resolved)
      for (const step of Object.values(task.steps))
        expect(step).toEqual({ unavailable: "binding_changed" });
  });
});
