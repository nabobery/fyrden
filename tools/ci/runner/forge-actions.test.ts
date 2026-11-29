// Actions stored on this forge, through the pinned gitea/runner (RUNNER_VERSION) against
// fyrden-api under `wrangler dev` with forge actions on. Two runners of one organization: a
// shared one, selected for several repositories, and a dedicated one, selected for the action
// repository `tools` alone. Each keeps its action cache (`host.workdir_parent`) in its own
// mounted directory, so a tree it fetched outlives one `daemon --once`.
//
// Asserted: `tools` (shared with nobody) runs its own action by tag and by full commit on the
// dedicated runner only, the shared runner refusing it and taking the next job instead; another
// repository naming `tools` by short form is bound to github.com and fetches nothing here; once
// `tools` is shared, a sibling repository's job fetches it on the shared runner, and a third
// repository's composite action naming it with the runner's own `self:` form reads the cached
// tree without a request; a forge action whose repository was renamed, moved to another account
// or deleted fails its job when it is offered, before the runner gets it.
//
// Observed only (printed, never pass or fail): what the same `self:` reference reads after
// `tools` is unshared without purging the shared runner's cache, after the purge, and once
// `tools` is shared again with nothing cached, and in a job whose own steps also name `tools`;
// uncached, it is fetched with the job's own token.
//
// Measured: every request under the action repository's path that the seam passed on, per
// uncached fetch, printed for each runner version and checked against what a reservation charges.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mentionsToken } from "@fyrden/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

interface Exit {
  code: number | null;
  output: string;
}

function exec(command: string, args: readonly string[], onLine?: (line: string) => void) {
  return new Promise<Exit>((done, fail) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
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
    child.on("error", fail);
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

const instanceUrl = () => `http://${LINUX ? "127.0.0.1" : "host.docker.internal"}:${forge.port}`;

interface Runner {
  readonly name: string;
  /** Its data directory: configuration, credential and action cache. */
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
    "  labels:",
    `    - "${LABEL}"`,
    "cache:",
    "  enabled: false",
    "container:",
    ...(LINUX ? ["  network: host"] : []),
    "  force_pull: false",
    "host:",
    "  workdir_parent: /data/act",
    "",
  ].join("\n");
}

function runnerArgs(runner: Runner, name: string, extra: readonly string[], command: string[]) {
  return [
    "run",
    "--rm",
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

/** A runner of the organization selected for `repos`, registered. */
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
        instanceUrl(),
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

/** `daemon --once`: it polls until it is given a task, runs it, and exits. */
function daemon(runner: Runner): Promise<Exit> {
  return exec(
    "docker",
    runnerArgs(
      runner,
      runner.name,
      ["-v", "/var/run/docker.sock:/var/run/docker.sock"],
      ["daemon", "--once"],
    ),
    (line) => note(shown(line).slice(0, 2000)),
  );
}

async function ran(runner: Runner, exit: Promise<Exit>): Promise<void> {
  const done = await exit;
  expect(done.code, `${runner.name}: ${shown(done.output).slice(-20_000)}`).toBe(0);
}

/** What a container as root left in a runner's data directory, removed from a container. */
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

/** The composite action every forge action repository here holds at its root. */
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

/** Pushes `source` as the repository's workflow; the run's id once each of its jobs is pending. */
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

/** The requests under `account/repo`'s path (its archive and git URLs) after position `from`. */
async function repoRequests(repo: string, from: number, account = org): Promise<Forwarded[]> {
  const under = new RegExp(`^/${account}/${repo}(\\.git)?/`, "i");
  return (await forwarded()).slice(from).filter((r) => under.test(r.path));
}

const mark = async () => (await forwarded()).length;

/**
 * One uncached fetch: the archive request answered 404, which the runner does not retry, then its
 * git requests (verified: `fetch_action.go` at the pinned tags).
 */
function oneFetch(requests: readonly Forwarded[]): Forwarded[] {
  expect(
    requests.filter((r) => r.path.includes("/archive/")),
    JSON.stringify(requests),
  ).toHaveLength(1);
  expect(requests[0]?.status).toBe(404);
  expect(requests.slice(1).map((r) => r.status)).toEqual(requests.slice(1).map(() => 200));
  return [...requests];
}

/**
 * The Worker requests a reservation charges per forge fetch, read from the API's source: importing
 * it would bring the Workers types into this package.
 */
function chargedFetchRequests(): number {
  const source = readFileSync(
    join(import.meta.dirname, "../../../apps/api/src/ci/budget.ts"),
    "utf8",
  );
  const charged = /export const CI_FORGE_FETCH: CiVector = \{[^}]*?worker_requests: (\d+)/.exec(
    source,
  );
  expect(charged, "the per-fetch price in apps/api/src/ci/budget.ts").not.toBeNull();
  return Number(charged?.[1]);
}

const measured: { what: string; requests: readonly Forwarded[] }[] = [];

/** The resolutions the run's tasks stored (`run_instances.actions`), read from its run object. */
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
}

beforeAll(async () => {
  binary = await runnerBinary(VERSION, hostArch());
  for (const image of [IMAGE, RUNNER_IMAGE])
    if ((await docker(["image", "inspect", image])).code !== 0) {
      note(`pulling ${image}`);
      const pulled = await docker(["pull", image]);
      expect(pulled.code, pulled.output).toBe(0);
    }
  forge = await startForge("forge-actions", {
    primary: seam,
    vars: {
      FYRDEN_CI_RUNNERS: "on",
      FYRDEN_CI_MAX_JOB_MINUTES: "10",
      FYRDEN_CI_FORGE_ACTIONS: "on",
    },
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
  await git.ok(["push", "-q", "origin", "v1"], tools);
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
  for (const name of ["consumer", "peer", "bound", "sentinel"])
    await newRepo(name, { "README.md": `${name}\n` });

  shared = await register("shared", ["tools", "consumer", "peer", "bound", "sentinel"]);
  dedicated = await register("dedicated", ["tools"]);
  const { runners: listed } = await owner.api.call("orgs.runners.list", { org });
  expect(listed.map((r) => r.name).sort()).toEqual([dedicated.name, shared.name].sort());
  note(`fixture ready: ${org}, tools at ${toolsSha}`);
}, 300_000);

afterAll(async () => {
  await cleanUp();
  await forge?.stop();
}, 120_000);

describe(`gitea/runner ${VERSION}: actions stored on the forge`, () => {
  it("runs an unshared repository's own action, by tag and by full commit, only on a runner selected for it alone", async () => {
    const own = await pushWorkflow(
      "tools",
      workflow("own", {
        tag: uses(`${org}/tools@v1`, "tag"),
        commit: uses(`${org}/tools@${toolsSha}`, "commit"),
      }),
      2,
    );
    // The shared runner is offered both jobs and refuses each for its runner scope.
    const wide = daemon(shared);
    await eventually("the shared runner refused both jobs for their runner scope", async () => {
      const { results } = await queryDirectory(
        forge,
        "SELECT dedicated_until FROM ci_pending_jobs WHERE run_id = ?",
        [own],
      );
      return results.length === 2 && results.every((r) => r.dedicated_until) ? results : undefined;
    });
    const { jobs: waiting } = await owner.api.call("actions.runs.jobs.list", {
      owner: org,
      repo: "tools",
      run_id: own,
    });
    expect(waiting.map((j) => [j.status, j.waiting_for])).toEqual([
      ["queued", "dedicated_runner"],
      ["queued", "dedicated_runner"],
    ]);

    // Another repository naming it by short form is bound to github.com, and the shared runner
    // takes that job instead.
    const before = await mark();
    const other = await pushWorkflow(
      "consumer",
      workflow("other", { other: uses(`${org}/tools@${toolsSha}`, "consumer") }),
    );
    await ran(shared, wide);
    const otherRun = await completed("consumer", other);
    expect(otherRun.run.conclusion).toBe("failure");
    expect(await repoRequests("tools", before)).toEqual([]);
    const { bindings } = await owner.api.call("repos.actions.bindings.list", {
      owner: org,
      repo: "consumer",
    });
    expect(bindings).toMatchObject([{ owner: org, name: "tools", source: "github" }]);
    const resolved = await runActions(other);
    expect(resolved).toHaveLength(1);
    expect(Object.values(resolved[0]?.steps ?? {})).toEqual(["github"]);
    const { jobs: still } = await owner.api.call("actions.runs.jobs.list", {
      owner: org,
      repo: "tools",
      run_id: own,
    });
    expect(still.map((j) => j.status)).toEqual(["queued", "queued"]);

    // The runner selected for `tools` alone takes both, one task each, fetching from the forge.
    for (const job of ["tag", "commit"] as const) {
      const start = await mark();
      await ran(dedicated, daemon(dedicated));
      const requests = oneFetch(await repoRequests("tools", start));
      expect(requests[0]?.path).toBe(
        `/${org}/tools/archive/${job === "tag" ? "v1" : toolsSha}.tar.gz`,
      );
      measured.push({
        what: `by ${job === "tag" ? "tag" : "full commit"}, dedicated runner`,
        requests,
      });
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

  it("fetches a shared action on a shared runner, and serves its cached tree to a sibling's nested self: reference", async () => {
    await share("tools", "organization");
    const fetchedAt = await mark();
    const peer = await pushWorkflow(
      "peer",
      workflow("peer", { peer: uses(`${org}/tools@${toolsSha}`, "peer") }),
    );
    await ran(shared, daemon(shared));
    const peerRun = await completed("peer", peer);
    const peerLog = await logText("peer", peer, peerRun.jobs[0]?.id as number);
    expect(peerRun.run.conclusion, shown(peerLog)).toBe("success");
    expect(peerLog).toContain(`${MARK} for peer`);
    measured.push({
      what: "by full commit, shared runner",
      requests: oneFetch(await repoRequests("tools", fetchedAt)),
    });

    const nestedAt = await mark();
    const consumer = await pushWorkflow(
      "consumer",
      workflow("nested", { nested: [`      - uses: ${org}/nested@${nestedSha}`] }),
    );
    await ran(shared, daemon(shared));
    const nestedRun = await completed("consumer", consumer);
    const nestedLog = await logText("consumer", consumer, nestedRun.jobs[0]?.id as number);
    expect(nestedRun.run.conclusion, shown(nestedLog)).toBe("success");
    expect(nestedLog).toContain(`${MARK} for nested`);
    // Read from the shared runner's cache: no request for `tools`, which the repository is
    // entitled to read now that `tools` is shared with the organization.
    expect(await repoRequests("tools", nestedAt)).toEqual([]);
    oneFetch(await repoRequests("nested", nestedAt));
    const { access_level } = await owner.api.call("repos.actions.access.get", {
      owner: org,
      repo: "tools",
    });
    expect(access_level).toBe("organization");
  });

  it("records what a nested self: reference reads after the action is unshared, before and after the purge, and shared again uncached", async () => {
    await share("tools", "none");
    const observe = async (label: string, repo = "consumer", steps: string[] = []) => {
      const at = await mark();
      const runId = await pushWorkflow(
        repo,
        workflow(`nested-${label}`, {
          nested: [...steps, `      - uses: ${org}/nested@${nestedSha}`],
        }),
      );
      await ran(shared, daemon(shared));
      const { run, jobs } = await completed(repo, runId);
      const log = await logText(repo, runId, jobs[0]?.id as number);
      const requests = await repoRequests("tools", at);
      note(
        `observed, ${label}: run ${run.conclusion}; ran the action: ${log.includes(`${MARK} for nested`)}; ` +
          `requests for tools: ${JSON.stringify(requests)}`,
      );
    };
    await observe("unshared-cached");
    await emptyCache(shared);
    await observe("unshared-purged");
    await share("tools", "organization");
    await observe("shared-uncached");
    // A repository whose own steps name `tools` (by tag), so its job token's grant covers it.
    await emptyCache(shared);
    await observe("granted-uncached", "peer", uses(`${org}/tools@v1`, "granted"));
  });

  it("fails a job whose forge action was renamed, moved to another account or deleted, fetching nothing", async () => {
    const actions = ["renamed", "moved", "removed"] as const;
    const bind = await pushWorkflow(
      "bound",
      workflow("bind", {
        bind: actions.flatMap((name) => uses(`${org}/${name}@v1`, name)),
      }),
    );
    await ran(shared, daemon(shared));
    const bound = await completed("bound", bind);
    expect(bound.run.conclusion).toBe("success");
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
    const gone = await pushWorkflow(
      "bound",
      workflow(
        "gone",
        Object.fromEntries(actions.map((name) => [name, uses(`${org}/${name}@v1`, name)])),
      ),
      3,
    );
    // The jobs fail when they are offered, so the runner exits with the job queued behind them.
    const sentinel = await pushWorkflow(
      "sentinel",
      workflow("sentinel", { sentinel: ['      - run: echo "sentinel"'] }),
    );
    await ran(shared, daemon(shared));
    expect((await completed("sentinel", sentinel)).run.conclusion).toBe("success");
    const { run, jobs } = await completed("bound", gone);
    expect(run.conclusion).toBe("failure");
    note(`unavailable: ${JSON.stringify(jobs.map((j) => [j.name, j.conclusion, j.error]))}`);
    for (const name of actions) {
      const job = jobs.find((j) => j.name === name);
      expect(job?.conclusion, name).toBe("failure");
      expect(job?.error ?? "", name).toContain(`action_unavailable: \`${org}/${name}\``);
      expect(job?.steps, name).toEqual([]);
    }
    for (const name of ["renamed", "renamed-later", "moved", "removed"])
      expect(await repoRequests(name, at), name).toEqual([]);
    expect(await repoRequests("moved", at, away)).toEqual([]);
    const resolved = await runActions(gone);
    expect(resolved).toHaveLength(3);
    for (const task of resolved)
      for (const step of Object.values(task.steps))
        expect(step).toEqual({ unavailable: "binding_changed" });
  });

  it("charges each reservation at least the requests one uncached forge fetch made", () => {
    for (const { what, requests } of measured)
      note(
        `measured, ${what}: ${requests.length} Worker requests (${requests.map((r) => `${r.method} ${r.path.replace(org, "<org>")} ${r.status}`).join("; ")})`,
      );
    expect(measured).toHaveLength(3);
    const most = Math.max(...measured.map((m) => m.requests.length));
    expect(most).toBeLessThanOrEqual(chargedFetchRequests());
  });
});
