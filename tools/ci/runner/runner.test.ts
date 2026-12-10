// The pinned gitea/runner (RUNNER_VERSION, 6.0.0 by default) against
// fyrden-api under `wrangler dev`, in Docker, one runner container at a time:
// it registers with a token minted through the REST operation, takes the job
// of the run a `git push` of the workflow started, runs it in a job container
// with the github context that push's trigger built (the job prints its
// GITHUB_* variables), streams its log and reports the result. The run's job
// must succeed with its output, and its log must be stored whole:
// R2 chunks, named by the run object's manifest from row 0, holding every row
// the runner sent (the seam, its instance URL, records each UpdateLog on the
// way to the API) once and in order, and the final ack covering the final call.
// A second job prints one line larger than the API's 4 MiB request prefix and
// then more: the runner sends that line as one row, the API records it as
// omitted, the runner receives the ack past it (its next call starts there),
// the lines after it are stored, and the log ends incomplete while the job
// still succeeds.
// A fork's pull request job (approved) and a public repository's job, queued
// before it in the same account with the runner's label, are never assigned.
// The stock artifact actions, at the pinned pairs, upload a small file and
// 45 MiB of random bytes and download them unchanged through the runtime
// token, the Twirp service and the signed blob URLs (the runner's 307 to an
// `http` instance); with the runner's `patch_actions: false` they refuse.
//
// Needs Docker (the daemon's socket is handed to the runner, which starts the
// job container) and the job image; the binary is downloaded once, checked
// against its pinned SHA-256, into `$FYRDEN_RUNNER_CACHE` or
// `~/.cache/fyrden-runner`.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mentionsToken } from "@fyrden/domain";
import { isFinalSentinel, maskCrossLength } from "@fyrden/domain/ci";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DecodedUpdateLog,
  decodeUpdateLogRequest,
  Result,
} from "../../../apps/api/src/runner/proto/messages.js";
import { decodeUpdateLogResponse } from "../../../apps/api/test/helpers/runner-proto.js";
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
import { storedLogShape } from "./log-accounting.js";
import { watchLog } from "./log-viewer.js";
import { runRunnerStep } from "./run-step.js";

const VERSION = runnerVersion(process.env.RUNNER_VERSION);
const ARCH = hostArch();
let fixtureCleanupFailed = false;
/**
 * The job image the runner's label names; the runner itself runs in it too
 * (it needs nothing else). Pinned to the multi-platform index (linux/amd64 and
 * linux/arm64) `node:24-slim` named on Docker Hub, read with
 * `docker buildx imagetools inspect node:24-slim` on 2026-11-15 (image created
 * 2026-11-11, docker-node 1274f3ee, bookworm-slim). The runner takes the
 * digest in a label (measured with both pinned releases).
 */
const IMAGE =
  "node:24-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
const LABEL = `ubuntu-latest:docker://${IMAGE}`;
/**
 * Where the runner itself runs for jobs that use actions: it clones them with
 * `git`, which the job image lacks. Pinned to the multi-platform index of
 * `buildpack-deps:bookworm-scm` on Docker Hub, read with
 * `docker buildx imagetools inspect buildpack-deps:bookworm-scm` on
 * 2026-11-29 (image created 2026-11-24, docker-library revision d0ecd4b7).
 */
const RUNNER_GIT_IMAGE =
  "buildpack-deps:bookworm-scm@sha256:c1074fbc2283024832adb97a9dab3f7717bbbb49e606cd00ccbfcdcb4ca92c8d";
const seam = join(import.meta.dirname, "../e2e/fixtures/run-seam/wrangler.jsonc");

const nonce = randomBytes(4).toString("hex");
const CONTAINER = `fyrden-runner-${nonce}`;
const WORKFLOW_NAME = `runner-${nonce}`;
const BURST = 120;
const CONTEXT_VARS = [
  "GITHUB_EVENT_NAME",
  "GITHUB_REF",
  "GITHUB_REF_NAME",
  "GITHUB_REF_TYPE",
  "GITHUB_SHA",
  "GITHUB_REPOSITORY",
  "GITHUB_REPOSITORY_OWNER",
  "GITHUB_REPOSITORY_ID",
  "GITHUB_ACTOR",
  "GITHUB_ACTOR_ID",
  "GITHUB_TRIGGERING_ACTOR",
  "GITHUB_RUN_ID",
  "GITHUB_RUN_NUMBER",
  "GITHUB_WORKFLOW_REF",
  "GITHUB_WORKFLOW_SHA",
  "GITHUB_HEAD_REF",
  "GITHUB_BASE_REF",
];
const TRICKLE = 5;
const WORKFLOW = [
  `name: ${WORKFLOW_NAME}`,
  "on: push",
  "jobs:",
  "  build:",
  "    runs-on: ubuntu-latest",
  "    outputs:",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression, as plain text
  "      answer: ${{ steps.answer.outputs.value }}",
  "    steps:",
  // Past the runner's 100-row batch at once, then rows that arrive one by one.
  "      - name: burst",
  `        run: for i in $(seq 1 ${BURST}); do echo "burst $i"; done`,
  "      - name: trickle",
  `        run: for i in $(seq 1 ${TRICKLE}); do echo "trickle $i"; sleep 1; done`,
  "      - id: answer",
  '        run: echo "value=42" >> "$GITHUB_OUTPUT"',
  "      - name: context",
  `        run: for v in ${CONTEXT_VARS.join(" ")}; do echo "ctx $v=$(printenv $v)"; done`,
].join("\n");
const PRINTED = [
  ...Array.from({ length: BURST }, (_, i) => `burst ${i + 1}`),
  ...Array.from({ length: TRICKLE }, (_, i) => `trickle ${i + 1}`),
];
/** One line of 5 MiB: past the API's 4 MiB request prefix even alone, so never readable. */
const HUGE = 5 * 1024 * 1024;
/** The API's `MAX_RUNTIME_TOKEN_BYTES`, the cap on the job's longest mask, its runtime token. */
const RUNTIME_TOKEN_MAX_BYTES = 512;
/**
 * Longer than the API masks after an omitted row, the longest crossing form of a runtime token
 * at its cap, so the lines after this one are stored as printed.
 */
const GAP_FILLER = "p".repeat(maskCrossLength("a".repeat(RUNTIME_TOKEN_MAX_BYTES)) + 1);
const BIG_NAME = `${WORKFLOW_NAME}-big`;
const BIG_WORKFLOW = [
  `name: ${BIG_NAME}`,
  "on: push",
  "jobs:",
  "  big:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - name: huge",
  `        run: node -e "process.stdout.write('h'.repeat(${HUGE}) + '\\n')"; echo '${GAP_FILLER}'; echo "after ${nonce}"`,
  "      - name: tail",
  `        run: echo "tail ${nonce}"`,
].join("\n");

/**
 * The pinned artifact action pairs: each tag read as a commit with
 * `gh api repos/actions/<action>/git/ref/tags/<tag>` on 2026-11-29 (verified).
 */
const ARTIFACT_PAIRS = [
  {
    label: "v4",
    upload: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2",
    download: "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0",
  },
  {
    label: "v7",
    upload: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2",
    download: "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2",
  },
] as const;
const ARTIFACT_BYTES = 45 * 1024 * 1024;
const ARTIFACTS_EQUAL = `artifacts equal ${nonce}`;
const RAW_EQUAL = `raw artifact equal ${nonce}`;

function artifactWorkflow(name: string, pair: (typeof ARTIFACT_PAIRS)[number]): string {
  return [
    `name: ${name}`,
    "on: push",
    "jobs:",
    "  artifacts:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: make files",
    "        run: |",
    "          mkdir -p out",
    `          echo "small ${nonce}" > out/small.txt`,
    `          head -c ${ARTIFACT_BYTES} /dev/urandom > out/big.bin`,
    `      - uses: ${pair.upload}`,
    "        with:",
    "          name: files",
    "          path: out/",
    `      - uses: ${pair.download}`,
    "        with:",
    "          name: files",
    "          path: back/",
    "      - name: compare",
    `        run: cmp out/small.txt back/small.txt && cmp out/big.bin back/big.bin && echo "${ARTIFACTS_EQUAL}"`,
    ...(pair.label === "v7"
      ? [
          `      - uses: ${pair.upload}`,
          "        with:",
          "          path: out/small.txt",
          "          archive: false",
          `      - uses: ${pair.download}`,
          "        with:",
          "          name: small.txt",
          "          path: raw/",
          "      - name: compare raw",
          `        run: cmp out/small.txt raw/small.txt && echo "${RAW_EQUAL}"`,
        ]
      : []),
  ].join("\n");
}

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

/**
 * For the job's output: lines naming a token are left out, and so are the masking job's split
 * lines, each holding half the job token, which the runner prints unmasked in its own output.
 */
const shown = (text: string) =>
  text
    .split("\n")
    .map((line) =>
      mentionsToken(line) || line.includes("mask-split")
        ? "[a line naming a token, left out]"
        : line,
    )
    .join("\n");

const note = (text: string) => process.stderr.write(`[runner ${VERSION}] ${text}\n`);

let forge: Forge;
let owner: Account;
let org = "";
let repoId = "";
let binary = "";
let data = "";
/** Runs whose jobs a runner of the organization must never be given, queued before the eligible one. */
let forkRun = "";
let publicRun = "";
const completedRuns = new Set<string>();

const never = (name: string, on: string) =>
  [
    `name: ${name}`,
    `on: ${on}`,
    "jobs:",
    "  build:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo never",
    "",
  ].join("\n");

async function triggered(repo: string, event: string, sha: string): Promise<StoredRun> {
  const id = (await owner.api.call("repos.get", { owner: org, repo })).id;
  const found = await eventually(`a ${event} run of ${org}/${repo} at ${sha}`, async () => {
    const runs = (await storedRuns(forge, id)).filter((r) => r.event === event && r.sha === sha);
    return runs.length > 0 ? runs : undefined;
  });
  expect(found).toHaveLength(1);
  return found[0] as StoredRun;
}

async function pending(runId: string) {
  expect(runId).toMatch(/^[0-9A-Z]{26}$/);
  const { results } = await queryDirectory(
    forge,
    `SELECT p.repo_id, p.fork, p.claimed_by, r.visibility FROM ci_pending_jobs p
     JOIN repos r ON r.id = p.repo_id WHERE p.run_id = ?`,
    [runId],
  );
  return results;
}

async function queuedUnreserved(repo: string, runId: string) {
  await eventually(`the job of ${runId} queued`, async () => {
    const { jobs } = await owner.api.call("actions.runs.jobs.list", {
      owner: org,
      repo,
      run_id: runId,
    });
    return jobs.length === 1 && jobs[0]?.status === "queued" ? jobs : undefined;
  });
  const res = await fetch(`${forge.origin}/__runs/reserve-now`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ runId }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { seq: number; state: string; waitingFor: string | null }[];
}

async function queued(repo: string, runId: string) {
  await eventually(`the job of ${runId} queued`, async () => {
    const { jobs } = await owner.api.call("actions.runs.jobs.list", {
      owner: org,
      repo,
      run_id: runId,
    });
    return jobs.length === 1 && jobs[0]?.status === "queued" ? jobs : undefined;
  });
  return eventually(`the job of ${runId} pending`, async () => {
    const rows = await pending(runId);
    return rows.length === 1 ? rows : undefined;
  });
}

async function cleanUp(): Promise<void> {
  for (const name of [CONTAINER, `${CONTAINER}-register`])
    await docker(["rm", "-f", name]).catch(() => undefined);
  const [containers, networks, volumes] = await Promise.all([
    docker(["ps", "-aq", "--filter", `name=WORKFLOW-${WORKFLOW_NAME}`]),
    docker(["network", "ls", "-q", "--filter", `name=WORKFLOW-${WORKFLOW_NAME}`]),
    docker(["volume", "ls", "-q", "--filter", `name=WORKFLOW-${WORKFLOW_NAME}`]),
  ]);
  const ids = (exit: Exit) => exit.output.split("\n").filter((id) => /^[0-9a-zA-Z_.-]+$/.test(id));
  const left = { containers: ids(containers), networks: ids(networks), volumes: ids(volumes) };
  if (left.containers.length) await docker(["rm", "-f", ...left.containers]);
  if (left.networks.length) await docker(["network", "rm", ...left.networks]);
  if (left.volumes.length) await docker(["volume", "rm", "-f", ...left.volumes]);
  note(
    `cleanup: removed ${left.containers.length} job containers, ${left.networks.length} networks, ${left.volumes.length} volumes the runner left`,
  );
}

interface RunnerProcess {
  readonly config?: string;
  readonly image?: string;
}

/**
 * `docker run` of the runner binary with its config, on the host's network
 * on Linux (the server listens on 127.0.0.1) and through Docker Desktop's
 * host name elsewhere.
 */
function runnerArgs(
  name: string,
  extra: readonly string[],
  command: readonly string[],
  process_: RunnerProcess = {},
) {
  return [
    "run",
    "--rm",
    "--name",
    name,
    ...(process.platform === "linux" ? ["--network", "host"] : []),
    "-v",
    `${binary}:/usr/local/bin/gitea-runner:ro`,
    "-v",
    `${data}:/data`,
    // Its working files stay in the container; the mount holds only the config and credential.
    "-w",
    "/tmp",
    ...extra,
    process_.image ?? IMAGE,
    "gitea-runner",
    "-c",
    process_.config ?? "/data/config.yaml",
    ...command,
  ];
}

const instanceUrl = () =>
  `http://${process.platform === "linux" ? "127.0.0.1" : "host.docker.internal"}:${forge.port}`;

const MASK_NAME = `${WORKFLOW_NAME}-mask`;
const MASK_GATE = `mask-${nonce}`;
const BACKFILL = `viewer-backfill ${nonce}`;
const LIVE = `viewer-live ${nonce}`;
const runtimeMask = Buffer.from(`runtime-${nonce}`).toString("hex");

function maskingWorkflow(gateUrl: string): string {
  return [
    `name: ${MASK_NAME}`,
    "on: push",
    "jobs:",
    "  mask:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: wait for the log viewer",
    "        run: |",
    "          node --input-type=module <<'NODE'",
    `          console.log(${JSON.stringify(BACKFILL)});`,
    '          for (let i = 0; i < 120; i++) console.log("before-viewer " + i);',
    `          const response = await fetch(${JSON.stringify(gateUrl)}, { signal: AbortSignal.timeout(120000) });`,
    '          if (!response.ok) throw new Error("The local gate refused the job.");',
    "          NODE",
    "      - name: print masked values",
    "        env:",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression, as plain text
    "          JOB_TOKEN: ${{ github.token }}",
    "        run: |",
    "          node <<'NODE'",
    "          const token = process.env.JOB_TOKEN;",
    '          if (!token) throw new Error("The job token was not provided.");',
    '          console.log("mask-plain:" + token);',
    '          console.log("mask-base64:" + Buffer.from(token).toString("base64"));',
    "          const half = Math.floor(token.length / 2);",
    '          console.log("mask-split:" + token.slice(0, half));',
    '          console.log(token.slice(half) + ":mask-split-end");',
    `          const runtime = Buffer.from(${JSON.stringify(`runtime-${nonce}`)}).toString("hex");`,
    '          console.log("::add-mask::" + runtime);',
    '          console.log("mask-runtime:" + runtime);',
    `          console.log(${JSON.stringify(LIVE)});`,
    '          for (let i = 0; i < 120; i++) console.log("after-viewer " + i);',
    "          NODE",
  ].join("\n");
}

async function createLogGate() {
  let arrive!: () => void;
  const ready = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  let waiting: ServerResponse | undefined;
  let released = false;
  const release = () => {
    released = true;
    waiting?.end("released");
  };
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== `/${MASK_GATE}`) {
      response.writeHead(404).end();
      return;
    }
    waiting = response;
    arrive();
    if (released) response.end("released");
  });
  server.maxConnections = 4;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The local log gate has no port.");
  return {
    async ready(signal: AbortSignal) {
      signal.throwIfAborted();
      let abort: () => void = () => undefined;
      try {
        await Promise.race([
          ready,
          new Promise<never>((_resolve, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
          }),
        ]);
        signal.throwIfAborted();
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
    release,
    url: `http://${process.platform === "linux" ? "127.0.0.1" : "host.docker.internal"}:${address.port}/${MASK_GATE}`,
    async close() {
      release();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

beforeAll(async () => {
  binary = await runnerBinary(VERSION, ARCH);
  note(`binary ${binary} (SHA-256 checked)`);
  note("checking job image");
  for (const image of [IMAGE, RUNNER_GIT_IMAGE])
    if ((await docker(["image", "inspect", image])).code !== 0) {
      note(`pulling ${image}`);
      const pulled = await docker(["pull", image]);
      expect(pulled.code, pulled.output).toBe(0);
    }
  note("starting local forge");
  // Each job is priced at 10 minutes (the runner's own timeout here), so this file's jobs fit
  // one day of Free's default CI allowance.
  forge = await startForge("runner", {
    primary: seam,
    vars: {
      FYRDEN_CI_RUNNERS: "on",
      FYRDEN_CI_MAX_JOB_MINUTES: "10",
      FYRDEN_CI_ARTIFACTS_ON_FREE: "1",
    },
  });
  note("creating fixture repository");
  owner = await forge.user(`own${nonce}`);
  org = `org${nonce}`;
  await forge.admin.api.call("admin.orgs.create", { login: org, admin: owner.handle });
  const repo = await owner.api.call("orgs.repos.create", { org, name: "app" });
  repoId = repo.id;
  const git = new Git(forge, owner);
  const newRepo = async (name: string, files: Record<string, string>) => {
    const work = join(forge.scratch, name);
    await git.ok(["init", "-q", "-b", "main", work]);
    await git.ok(["remote", "add", "origin", git.url(org, name)], work);
    const sha = await git.commit(work, files, "first");
    await git.ok(["push", "-q", "origin", "main"], work);
    return sha;
  };
  await newRepo("app", { "README.md": "runner fixture\n" });

  // A public repository's job: no operation makes a repository public, so the directory is set.
  const pub = await owner.api.call("orgs.repos.create", { org, name: "pub" });
  const visibility = await queryDirectory(
    forge,
    "UPDATE repos SET visibility = 'public' WHERE id = ?",
    [pub.id],
  );
  expect(visibility.changes).toBe(1);
  const pubSha = await newRepo("pub", {
    ".github/workflows/ci.yml": never(`${WORKFLOW_NAME}-public`, "push"),
  });
  publicRun = (await triggered("pub", "push", pubSha)).runId;
  expect(await queuedUnreserved("pub", publicRun)).toMatchObject([
    { seq: 1, state: "wanted", waitingFor: null },
  ]);
  expect(await pending(publicRun)).toEqual([]);

  // A fork's pull request from a first-time contributor, approved by the owner.
  await owner.api.call("orgs.repos.create", { org, name: "base" });
  await newRepo("base", { "README.md": "base\n" });
  const contributor = await forge.user(`con${nonce}`);
  await owner.api.call("repos.collaborators.set", {
    owner: org,
    repo: "base",
    username: contributor.handle,
    permission: "pull",
  });
  await contributor.api.call("repos.fork", { owner: org, repo: "base" });
  const contributorGit = new Git(forge, contributor);
  const fork = await contributorGit.clone(contributor.handle, "base", "fork");
  await contributorGit.ok(["checkout", "-q", "-b", "change"], fork);
  const forkSha = await contributorGit.commit(
    fork,
    { ".github/workflows/ci.yml": never(`${WORKFLOW_NAME}-fork`, "pull_request") },
    "a workflow",
  );
  await contributorGit.ok(["push", "-q", "origin", "change"], fork);
  await contributor.api.call("pulls.create", {
    owner: org,
    repo: "base",
    title: "change",
    head: `${contributor.handle}:change`,
    base: "main",
  });
  forkRun = (await triggered("base", "pull_request", forkSha)).runId;
  expect(
    (await owner.api.call("actions.runs.get", { owner: org, repo: "base", run_id: forkRun }))
      .approval,
  ).toMatchObject({ state: "waiting" });
  await owner.api.call("actions.runs.approve", { owner: org, repo: "base", run_id: forkRun });
  expect(await queuedUnreserved("base", forkRun)).toMatchObject([
    { seq: 1, state: "wanted", waitingFor: null },
  ]);
  expect(await pending(forkRun)).toEqual([]);

  data = await mkdtemp(join(tmpdir(), "fyrden-runner-data-"));
  const config = (patchActions: boolean) =>
    [
      "log:",
      "  level: debug",
      "runner:",
      "  file: /data/.runner",
      "  capacity: 1",
      "  timeout: 10m",
      ...(patchActions ? [] : ["  patch_actions: false"]),
      "  labels:",
      `    - "${LABEL}"`,
      "cache:",
      "  enabled: false",
      "container:",
      ...(process.platform === "linux" ? ["  network: host"] : []),
      "  force_pull: false",
      "",
    ].join("\n");
  await writeFile(join(data, "config.yaml"), config(true));
  await writeFile(join(data, "config-unpatched.yaml"), config(false));
  note("fixture ready");
}, 300_000);

afterAll(async () => {
  note("cleaning up runner resources");
  await cleanUp();
  if (data) await rm(data, { recursive: true, force: true });
  note("stopping local forge");
  await forge?.stop();
  note("cleanup complete");
}, 120_000);

interface RecordedUpdateLog {
  readonly status: number;
  readonly request: DecodedUpdateLog;
  readonly ack: number;
  /** The API stopped reading the body before its end. */
  readonly cancelled: boolean;
  readonly sealed: boolean;
}

/**
 * The UpdateLog calls the seam recorded for wire task `wireId`, in arrival
 * order, decoded with the API's own codec (a body longer than the 4 MiB the
 * seam records as the prefix it is).
 */
async function recordedUpdateLogs(wireId: number): Promise<RecordedUpdateLog[]> {
  const res = await fetch(`${forge.origin}/__runs/recorded`);
  expect(res.status).toBe(200);
  const entries = (await res.json()) as {
    request: string;
    whole: boolean;
    cancelled: boolean;
    status: number | null;
    response: string | null;
    error: string | null;
    sealed?: boolean;
  }[];
  return entries
    .map((entry) => {
      expect(entry.error, "an UpdateLog the seam could not forward").toBeNull();
      expect(entry.status, "an UpdateLog still unanswered").not.toBeNull();
      const ok = entry.status === 200;
      return {
        status: entry.status as number,
        request: decodeUpdateLogRequest(Buffer.from(entry.request, "base64"), {
          truncated: !entry.whole,
        }),
        ack: ok
          ? decodeUpdateLogResponse(Buffer.from(entry.response ?? "", "base64")).ackIndex
          : -1,
        cancelled: entry.cancelled,
        sealed: entry.sealed ?? false,
      };
    })
    .filter((call) => call.request.taskId === wireId);
}

async function runDatabase(runId: string): Promise<DatabaseSync> {
  const dir = join(forge.scratch, "state", "v3", "do", "fyrden-api-RunDO");
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sqlite"))) {
    const db = new DatabaseSync(join(dir, file), { readOnly: true });
    const row = db.prepare("SELECT run_id FROM runs").get() as { run_id: string } | undefined;
    if (row?.run_id === runId) return db;
    db.close();
  }
  throw new Error(`no run object database for ${runId} in ${dir}`);
}

let registration: Promise<void> | undefined;

/** Registers the runner, once: its credential stays in the data directory for every later job. */
function register(): Promise<void> {
  registration ??= (async () => {
    note("registering runner");
    const { token } = await owner.api.call("orgs.runners.registration_tokens.create", { org });
    const registered = await docker(
      runnerArgs(
        `${CONTAINER}-register`,
        [],
        [
          "register",
          "--no-interactive",
          "--instance",
          instanceUrl(),
          "--token",
          token,
          "--name",
          CONTAINER,
          "--labels",
          LABEL,
        ],
      ),
    );
    note(`register: exit ${registered.code}\n${shown(registered.output)}`);
    expect(registered.code, shown(registered.output)).toBe(0);
    const runners = await owner.api.call("orgs.runners.list", { org });
    expect(runners.runners).toMatchObject([{ name: CONTAINER, version: `v${VERSION}` }]);
  })();
  return registration;
}

async function runWorkflow(
  name: string,
  source: string,
  afterStart?: (runId: string, signal: AbortSignal) => Promise<void>,
  runner: RunnerProcess = {},
) {
  if (fixtureCleanupFailed)
    throw new Error("The runner fixture was not cleaned up; it cannot be reused.");
  await register();
  const git = new Git(forge, owner);
  const work = join(forge.scratch, "app");
  const sha = await git.commit(
    work,
    { ".github/workflows/ci.yml": `${source}\n` },
    `workflow ${name}`,
  );
  await git.ok(["push", "-q", "origin", "main"], work);
  const pushed = await triggered("app", "push", sha);
  const runId = pushed.runId;
  expect(await queued("app", runId)).toMatchObject([
    { repo_id: repoId, fork: 0, claimed_by: null, visibility: "private" },
  ]);
  // Unverified runner contract: --once polls until a task, runs it, and exits;
  // this test exercises it.
  const daemon = exec(
    "docker",
    runnerArgs(
      CONTAINER,
      ["-v", "/var/run/docker.sock:/var/run/docker.sock"],
      ["daemon", "--once"],
      runner,
    ),
    (line) => note(shown(line).slice(0, 2000)),
  );
  if (afterStart) {
    await runRunnerStep(
      daemon,
      (signal) => afterStart(runId, signal),
      () => docker(["rm", "-f", CONTAINER]),
    );
  }

  note(`run ${runId}: waiting for runner exit`);
  const exit = await daemon;
  note(`daemon: exit ${exit.code}`);
  expect(exit.code, shown(exit.output)).toBe(0);

  note(`run ${runId}: checking completion`);
  const run = await eventually("the run completed", async () => {
    const r = await owner.api.call("actions.runs.get", {
      owner: org,
      repo: "app",
      run_id: runId,
    });
    return r.status === "completed" ? r : undefined;
  });
  const { jobs } = await owner.api.call("actions.runs.jobs.list", {
    owner: org,
    repo: "app",
    run_id: runId,
  });
  completedRuns.add(runId);
  return { runId, run, jobs, exit, sha, pushed };
}

async function storedLines(
  runId: string,
  manifest: readonly { start_index: number; end_index: number; r2_key: string }[],
) {
  const res = await fetch(`${forge.origin}/__runs/${runId}/chunks`);
  expect(res.status).toBe(200);
  const objects = (await res.json()) as { key: string; text: string | null }[];
  const text = new Map(objects.map((o) => [o.key, o.text ?? ""]));
  const rows = manifest.flatMap((chunk) =>
    (text.get(chunk.r2_key) ?? "")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => ({
        ...(JSON.parse(l) as { i: number; c?: string; omitted?: string; bytes?: number }),
        chunk,
      })),
  );
  return { objects, rows };
}

async function readBack(runId: string, jobId: number) {
  const job = { owner: org, repo: "app", run_id: runId, job_id: jobId };
  const rows: { i: number; c: string | undefined }[] = [];
  const pageAt = (cursor?: string) =>
    owner.api.call("actions.runs.jobs.logs.read", {
      ...job,
      max_bytes: 1024,
      ...(cursor !== undefined && { cursor }),
    });
  let page: Awaited<ReturnType<typeof pageAt>> | undefined;
  while (page?.next_cursor !== null) {
    page = await pageAt(page?.next_cursor);
    rows.push(...page.rows.map((r) => ({ i: r.i, c: "c" in r ? r.c : undefined })));
  }
  const tail = await owner.api.call("actions.runs.jobs.logs.read", { ...job, tail: 3 });
  let text = "";
  let next: string | undefined =
    `${forge.origin}/api/v3/repos/${org}/app/actions/runs/${runId}/jobs/${jobId}/logs`;
  while (next !== undefined) {
    const page: Response = await fetch(next, {
      headers: { Authorization: `Bearer ${owner.token}` },
    });
    expect(page.status).toBe(200);
    text += await page.text();
    next = /^<([^>]+)>; rel="next"$/.exec(page.headers.get("Link") ?? "")?.[1];
  }
  return {
    rows,
    tail: tail.rows.map((r) => r.i),
    text: text.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /gm, ""),
  };
}

describe(`gitea/runner ${VERSION} against wrangler dev`, () => {
  it("registers, runs the pushed commit's job with its trigger's context, and stores its whole log", async () => {
    const { runId, run, jobs, sha, pushed } = await runWorkflow(WORKFLOW_NAME, WORKFLOW);

    const db = await runDatabase(runId);
    try {
      const instance = db
        .prepare("SELECT task, outputs FROM run_instances WHERE job_key = 'build'")
        .get() as { task: number; outputs: string | null };
      const log = db
        .prepare("SELECT ack_index, state, rows FROM ci_logs WHERE task = ?")
        .get(instance.task) as { ack_index: number; state: string; rows: number };
      const manifest = db
        .prepare(
          "SELECT start_index, end_index, r2_key FROM ci_log_chunks WHERE task = ? ORDER BY start_index",
        )
        .all(instance.task) as { start_index: number; end_index: number; r2_key: string }[];
      const res = await fetch(`${forge.origin}/__runs/${runId}/chunks`);
      expect(res.status).toBe(200);
      const objects = (await res.json()) as { key: string; text: string | null }[];
      const text = new Map(objects.map((o) => [o.key, o.text ?? ""]));
      const rows = manifest.flatMap((chunk) =>
        (text.get(chunk.r2_key) ?? "")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => ({ ...(JSON.parse(l) as { i: number; c: string }), chunk })),
      );
      const stored = shown(rows.map((r) => r.c).join("\n"));

      expect(run.conclusion, stored).toBe("success");
      expect(jobs).toMatchObject([
        { name: "build", status: "completed", conclusion: "success", log_complete: true },
      ]);
      expect(JSON.parse(instance.outputs ?? "null")).toEqual({ answer: "42" });
      expect(log.state).toBe("complete");
      const { wire_id: wireId } = db
        .prepare("SELECT wire_id FROM ci_tasks WHERE task = ?")
        .get(instance.task) as { wire_id: number };
      const calls = await recordedUpdateLogs(wireId);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call.status, "an UpdateLog refused").toBe(200);
      const sent = new Map<number, string>();
      for (const { request } of calls)
        request.rows.forEach((row, k) => {
          const position = request.index + k;
          const earlier = sent.get(position);
          // A resend carries the same row.
          if (earlier !== undefined) expect(row.content, `row ${position} resent`).toBe(earlier);
          sent.set(position, row.content);
        });
      const final = calls.findLast((call) => call.request.noMore);
      expect(final, "no final UpdateLog").toBeDefined();
      const last = (final as RecordedUpdateLog).request;
      const finalAck = (final as RecordedUpdateLog).ack;
      // The final answer covers the final request, and is the stored ack.
      expect(last.whole).toBe(true);
      expect(finalAck).toBe(last.index + last.rows.length);
      expect(log.ack_index).toBe(finalAck);
      // The older runner's sentinel: a final call of exactly one empty row, acked, never stored.
      const sentinel = last.rows.length === 1 && last.rows[0]?.content === "";
      const form = sentinel
        ? `a final call of one empty row at ${last.index} (acked, not stored)`
        : last.rows.length === 0
          ? `an empty final call at ${last.index}`
          : `a final call of ${last.rows.length} rows from ${last.index}`;
      note(`log end: ${form}`);
      expect(log.rows, form).toBe(sentinel ? finalAck - 1 : finalAck);
      // Every position below the final ack was sent, and each stored one holds what was sent.
      expect([...sent.keys()].sort((x, y) => x - y)).toEqual(
        Array.from({ length: finalAck }, (_, k) => k),
      );
      expect(rows.map((r) => r.c)).toEqual(Array.from({ length: log.rows }, (_, k) => sent.get(k)));

      // The manifest: contiguous from row 0 to the ack.
      let next = 0;
      for (const chunk of manifest) {
        expect(chunk.start_index, chunk.r2_key).toBe(next);
        expect(chunk.end_index).toBeGreaterThan(chunk.start_index);
        next = chunk.end_index;
      }
      expect(next).toBe(log.rows);
      // The objects under the run's prefix are the manifest's, each holding its range's rows in order.
      expect(objects.map((o) => o.key).sort()).toEqual(manifest.map((c) => c.r2_key).sort());
      expect(rows.map((r) => r.i)).toEqual(Array.from({ length: log.rows }, (_, k) => k));
      for (const row of rows) {
        expect(row.i).toBeGreaterThanOrEqual(row.chunk.start_index);
        expect(row.i).toBeLessThan(row.chunk.end_index);
      }
      // Every printed line once, in order; the runner's own lines (step headers, the
      // container's setup) around them.
      expect(rows.map((r) => r.c).filter((c) => /^(burst|trickle) \d+$/.test(c))).toEqual(PRINTED);
      const { steps } = jobs[0] as (typeof jobs)[number];
      expect(steps.length).toBeGreaterThan(0);
      expect(steps.map((s) => [s.status, s.conclusion])).toEqual(
        steps.map(() => ["completed", "success"]),
      );
      const burst = steps.find((s) => s.stage === "main" && s.log !== null);
      if (!burst?.log) throw new Error("no step has rows of the log");
      const { from, rows: count } = burst.log;
      expect(rows.slice(from, from + count).some((r) => r.c === PRINTED[0])).toBe(true);
      note(`steps: ${steps.map((s) => `${s.name} ${JSON.stringify(s.log)}`).join("; ")}`);
      const back = await readBack(runId, jobs[0]?.id as number);
      expect(back.rows).toEqual(rows.map(({ i, c }) => ({ i, c })));
      expect(back.tail).toEqual(rows.slice(-3).map((r) => r.i));
      // A row may hold newlines of its own: the runner prints some such lines.
      expect(back.text).toBe(`${rows.map((r) => r.c).join("\n")}\n`);
      const printed = Object.fromEntries(
        rows
          .map((r) => /^ctx (GITHUB_[A-Z_]+)=(.*)$/.exec(r.c))
          .filter((m) => m !== null)
          .map((m) => [m[1], m[2]]),
      );
      expect(printed).toEqual({
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_NAME: "main",
        GITHUB_REF_TYPE: "branch",
        GITHUB_SHA: sha,
        GITHUB_REPOSITORY: `${org}/app`,
        GITHUB_REPOSITORY_OWNER: org,
        GITHUB_REPOSITORY_ID: repoId,
        GITHUB_ACTOR: owner.handle,
        GITHUB_ACTOR_ID: owner.id,
        GITHUB_TRIGGERING_ACTOR: owner.handle,
        GITHUB_RUN_ID: runId,
        GITHUB_RUN_NUMBER: "1",
        GITHUB_WORKFLOW_REF: `${org}/app/.github/workflows/ci.yml@refs/heads/main`,
        GITHUB_WORKFLOW_SHA: sha,
        GITHUB_HEAD_REF: "",
        GITHUB_BASE_REF: "",
      });
      expect(pushed.github).toMatchObject({ run_id: runId, sha, actor: owner.handle });

      const acks = manifest.map((c) => c.end_index).join(", ");
      note(
        `run ${runId}: ${calls.length} UpdateLog calls (acks ${calls.map((c) => c.ack).join(", ")}); ${manifest.length} chunks, acks ${acks}; ` +
          `${log.rows} rows stored, ack ${log.ack_index}, log ${log.state}; outputs ${instance.outputs}`,
      );
    } finally {
      db.close();
    }
  });

  it("omits a line too large for any request, receives the ack past it and stores the lines after it", async () => {
    const { runId, run, jobs, exit } = await runWorkflow(BIG_NAME, BIG_WORKFLOW);
    const db = await runDatabase(runId);
    try {
      const instance = db.prepare("SELECT task FROM run_instances WHERE job_key = 'big'").get() as {
        task: number;
      };
      const { wire_id: wireId } = db
        .prepare("SELECT wire_id FROM ci_tasks WHERE task = ?")
        .get(instance.task) as { wire_id: number };
      const log = db
        .prepare("SELECT ack_index, state, rows, omitted_rows FROM ci_logs WHERE task = ?")
        .get(instance.task) as {
        ack_index: number;
        state: string;
        rows: number;
        omitted_rows: number;
      };
      const manifest = db
        .prepare(
          "SELECT start_index, end_index, r2_key FROM ci_log_chunks WHERE task = ? ORDER BY start_index",
        )
        .all(instance.task) as { start_index: number; end_index: number; r2_key: string }[];
      const { objects, rows } = await storedLines(runId, manifest);
      const stored = shown(rows.map((r) => r.c ?? `[omitted: ${r.omitted}]`).join("\n"));

      // The job's result does not depend on its log; the log is incomplete for good.
      expect(run.conclusion, stored).toBe("success");
      expect(jobs).toMatchObject([
        { name: "big", status: "completed", conclusion: "success", log_complete: false },
      ]);
      expect(log).toMatchObject({ state: "incomplete", omitted_rows: 1 });

      // One position is an omission record, of a row the runner framed at the line's size or more.
      const omitted = rows.filter((r) => r.omitted !== undefined);
      expect(omitted).toHaveLength(1);
      const gap = omitted[0] as (typeof rows)[number];
      expect(gap).toMatchObject({ omitted: "row_too_large" });
      expect(gap.bytes).toBeGreaterThanOrEqual(HUGE);
      expect(gap.c).toBeUndefined();
      expect(gap.chunk).toMatchObject({ start_index: gap.i, end_index: gap.i + 1 });
      // The lines after it are stored, in order, each once.
      const after = rows.filter((r) => r.i > gap.i).map((r) => r.c);
      expect(after.filter((c) => c === `after ${nonce}` || c === `tail ${nonce}`)).toEqual([
        `after ${nonce}`,
        `tail ${nonce}`,
      ]);
      expect(rows.every((r) => (r.c ?? "").length < HUGE)).toBe(true);
      expect(objects.map((o) => o.key).sort()).toEqual(manifest.map((c) => c.r2_key).sort());

      // What the runner sent: the line as one row, cut by the API's prefix in every call that
      // carried it first, and the API's answer past it reaching the runner, whose next call
      // starts there.
      const calls = await recordedUpdateLogs(wireId);
      for (const call of calls) expect(call.status, "an UpdateLog refused").toBe(200);
      const final = calls.findLast((call) => call.request.noMore);
      expect(final, "no final UpdateLog").toBeDefined();
      const { request: last, ack: finalAck } = final as RecordedUpdateLog;
      expect(last.whole).toBe(true);
      expect(finalAck).toBe(log.ack_index);
      // Contiguous from 0 to the ack: every position a row or the one omission, but for the
      // older runner's sentinel, which either runner form may end with after the gap.
      const shape = storedLogShape(last, finalAck, omitted.length);
      note(
        `log end: ${isFinalSentinel(last) ? `the sentinel at ${last.index} (acked, not stored)` : `a final call of ${last.rows.length} rows from ${last.index}`}`,
      );
      expect(rows.map((r) => r.i)).toEqual(shape.positions);
      expect(log.rows).toBe(shape.rows);
      const proven = calls.filter((c) => c.request.oversizedFirstRow !== undefined);
      expect(proven.length).toBeGreaterThan(0);
      for (const call of proven) {
        expect(call.request.index).toBe(gap.i);
        expect(call.ack).toBe(gap.i + 1);
        expect(call.request.oversizedFirstRow?.bytes).toBe(gap.bytes);
      }
      const firstPast = calls.findIndex((c) => c.request.index > gap.i);
      expect(firstPast, "no call after the omission started past it").toBeGreaterThan(
        calls.indexOf(proven[0] as RecordedUpdateLog),
      );

      const cut = calls.filter((c) => !c.request.whole);
      note(
        `run ${runId}: ${calls.length} UpdateLog calls (index→ack ${calls.map((c) => `${c.request.index}→${c.ack}`).join(", ")}); ` +
          `${cut.length} cut by the prefix (API stopped reading: ${cut.map((c) => c.cancelled).join(", ")}); ` +
          `${proven.length} proving row ${gap.i} oversized (${gap.bytes} bytes declared); ` +
          `${log.rows} rows stored, ${log.omitted_rows} omitted, ack ${log.ack_index}, log ${log.state}; ` +
          `runner errors reporting logs: ${exit.output.split("\n").filter((l) => /update ?log|report ?log|not all logs/i.test(l) && /error|fail/i.test(l)).length}`,
      );
    } finally {
      db.close();
    }
  });

  it("reports its real result when a sealed log stops acknowledging new rows", async () => {
    const gate = await createLogGate();
    const marker = `before-sealed-log ${nonce}`;
    let sealedRun: string | undefined;
    let cleanupFailure: unknown;
    const source = [
      `name: ${WORKFLOW_NAME}-sealed`,
      "on: push",
      "jobs:",
      "  sealed:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: before upgrade",
      "        run: |",
      "          node --input-type=module <<'NODE'",
      `          console.log(${JSON.stringify(marker)});`,
      '          for (let i = 0; i < 120; i++) console.log("before-seal " + i);',
      `          const gate = await fetch(${JSON.stringify(gate.url)}, { signal: AbortSignal.timeout(120000) });`,
      '          if (!gate.ok) throw new Error("The sealed-log gate refused the job.");',
      "          NODE",
      "      - name: after upgrade",
      "        env:",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression, as plain text
      "          JOB_TOKEN: ${{ github.token }}",
      "        run: |",
      "          node --input-type=module <<'NODE'",
      `          const url = ${JSON.stringify(`${instanceUrl()}/${org}/app.git/info/refs?service=git-upload-pack`)};`,
      '          const auth = Buffer.from("x-access-token:" + process.env.JOB_TOKEN).toString("base64");',
      '          const response = await fetch(url, { headers: { Authorization: "Basic " + auth, "Git-Protocol": "version=2" }, signal: AbortSignal.timeout(30000) });',
      '          if (response.status !== 200) throw new Error("The legacy job token could not read git: " + response.status);',
      '          if (!(await response.text()).startsWith("000eversion 2\\n")) throw new Error("The v2 git advertisement was missing.");',
      '          console.log("legacy-job-token-still-works");',
      '          for (let i = 0; i < 20; i++) console.log("discarded-after-seal " + i);',
      "          NODE",
    ].join("\n");
    try {
      const { runId, run, jobs } = await runWorkflow(
        `${WORKFLOW_NAME}-sealed`,
        source,
        async (runId, signal) => {
          await gate.ready(signal);
          const taskId = await eventually("a durable log before sealing", async () => {
            signal.throwIfAborted();
            const response = await fetch(`${forge.origin}/__runs/recorded`, { signal });
            const entries = (await response.json()) as {
              request: string;
              whole: boolean;
              status: number | null;
              response: string | null;
            }[];
            for (const entry of entries) {
              if (entry.status !== 200 || !entry.whole) continue;
              const request = decodeUpdateLogRequest(Buffer.from(entry.request, "base64"));
              const position = request.rows.findIndex((row) => row.content === marker);
              if (position < 0) continue;
              const ack = decodeUpdateLogResponse(
                Buffer.from(entry.response ?? "", "base64"),
              ).ackIndex;
              if (ack > request.index + position) return request.taskId;
            }
            return undefined;
          });
          sealedRun = runId;
          const sealed = await fetch(`${forge.origin}/__runs/${runId}/seal`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ taskId }),
            signal,
          });
          expect(sealed.status).toBe(200);
          gate.release();
        },
      );
      expect(run.conclusion).toBe("success");
      expect(jobs).toMatchObject([{ name: "sealed", conclusion: "success", log_complete: false }]);
      const response = await fetch(`${forge.origin}/__runs/${runId}/sealstate`);
      expect(response.status).toBe(200);
      const control = (await response.json()) as {
        taskId: number;
        ackIndex: number;
        results: { result: number; status: number }[];
      };
      expect(control.ackIndex).toBeGreaterThan(0);
      expect(control.results).toEqual([{ result: Result.SUCCESS, status: 200 }]);
      const calls = (await recordedUpdateLogs(control.taskId)).filter((call) => call.sealed);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call.ack === control.ackIndex)).toBe(true);
      expect(calls.some((call) => call.request.rows.length > 0)).toBe(true);
      const final = calls.filter((call) => call.request.noMore);
      expect(final.length).toBeGreaterThan(0);
      expect(final.length).toBeLessThanOrEqual(10);
      expect(
        calls.some((call) =>
          call.request.rows.some((row) => row.content === "legacy-job-token-still-works"),
        ),
      ).toBe(true);
      const db = await runDatabase(runId);
      try {
        const log = db.prepare("SELECT state, ack_index FROM ci_logs WHERE task = 1").get() as {
          state: string;
          ack_index: number;
        };
        expect(log).toEqual({ state: "incomplete", ack_index: control.ackIndex });
        const manifest = db
          .prepare("SELECT start_index, end_index, r2_key FROM ci_log_chunks ORDER BY start_index")
          .all() as { start_index: number; end_index: number; r2_key: string }[];
        const { rows } = await storedLines(runId, manifest);
        expect(rows.length).toBe(control.ackIndex);
        expect(rows.some((row) => row.c?.includes("discarded-after-seal"))).toBe(false);
        expect(rows.some((row) => row.c === "legacy-job-token-still-works")).toBe(false);
      } finally {
        db.close();
      }
      note(
        `run ${runId}: frozen log ack ${control.ackIndex}, ${calls.length} uploads (${final.length} final), job-token git read and final SUCCESS accepted, log incomplete`,
      );
    } finally {
      try {
        if (sealedRun) {
          const cleared = await fetch(`${forge.origin}/__runs/${sealedRun}/unseal`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
            signal: AbortSignal.timeout(30_000),
          });
          if (!cleared.ok)
            cleanupFailure = new Error(`The sealed-log cleanup failed (${cleared.status}).`);
          await cleared.arrayBuffer();
        }
      } catch (error) {
        cleanupFailure = error;
      } finally {
        await gate.close().catch((error: unknown) => {
          cleanupFailure ??= error;
        });
      }
      if (cleanupFailure) fixtureCleanupFailed = true;
    }
    if (cleanupFailure) throw cleanupFailure;
  });

  it("masks stored and live rows from a stock runner, with backfill before the job resumes", async () => {
    let viewer: Awaited<ReturnType<typeof watchLog>> | undefined;
    const gate = await createLogGate();
    let backfillCount = 0;
    try {
      const { runId, run, jobs } = await runWorkflow(
        MASK_NAME,
        maskingWorkflow(gate.url),
        async (runId, signal) => {
          await gate.ready(signal);
          // The marker is acked (so stored) before the viewer joins: it reaches the viewer as backfill.
          await eventually("the backfill marker acked", async () => {
            signal.throwIfAborted();
            const res = await fetch(`${forge.origin}/__runs/recorded`, { signal });
            const entries = (await res.json()) as {
              request: string;
              whole: boolean;
              status: number | null;
              response: string | null;
            }[];
            return (
              entries.some((entry) => {
                if (entry.status !== 200 || !entry.whole) return false;
                const request = decodeUpdateLogRequest(Buffer.from(entry.request, "base64"), {
                  truncated: false,
                });
                const k = request.rows.findIndex((row) => row.content === BACKFILL);
                if (k < 0) return false;
                const ack = decodeUpdateLogResponse(
                  Buffer.from(entry.response ?? "", "base64"),
                ).ackIndex;
                return ack > request.index + k;
              }) || undefined
            );
          });
          const listed = await owner.api.call(
            "actions.runs.jobs.list",
            { owner: org, repo: "app", run_id: runId },
            { signal },
          );
          const job = listed.jobs.find((job) => job.name === "mask");
          if (!job) throw new Error("The masking job was not listed.");
          const ticket = await owner.api.call(
            "actions.runs.jobs.live_ticket",
            { owner: org, repo: "app", run_id: runId, job_id: job.id },
            { signal },
          );
          viewer = await watchLog(ticket.url, owner.token, signal);
          await viewer.waitForRows((rows) => rows.some((row) => row.c === BACKFILL));
          backfillCount = viewer.rows.length;
          expect(viewer.rows.some((row) => row.c === LIVE)).toBe(false);
          gate.release();
          await viewer.waitForRows((rows) => rows.some((row) => row.c === LIVE));
        },
      );
      expect(run.conclusion).toBe("success");
      expect(jobs).toMatchObject([{ name: "mask", conclusion: "success", log_complete: true }]);
      if (!viewer) throw new Error("The masking viewer did not open.");
      const delivered = await viewer.completed();
      expect(delivered.code).toBe(1000);
      expect(delivered.end?.log).toBe("complete");
      const db = await runDatabase(runId);
      try {
        const instance = db.prepare("SELECT task FROM run_instances WHERE name = 'mask'").get() as {
          task: number;
        };
        const manifest = db
          .prepare(
            "SELECT start_index, end_index, r2_key FROM ci_log_chunks WHERE task = ? ORDER BY start_index",
          )
          .all(instance.task) as { start_index: number; end_index: number; r2_key: string }[];
        const { rows } = await storedLines(runId, manifest);
        expect(viewer.rows.length).toBe(rows.length);
        const mismatch = viewer.rows.findIndex(
          (row, index) => row.i !== rows[index]?.i || row.c !== rows[index]?.c,
        );
        expect(mismatch, "the first differing stored/live row index").toBe(-1);
        const contents = rows.map((row) => row.c ?? "");
        expect(contents.includes("mask-plain:***")).toBe(true);
        expect(contents.includes("mask-base64:***")).toBe(true);
        expect(contents.includes("mask-split:***")).toBe(true);
        expect(contents.includes("***:mask-split-end")).toBe(true);
        expect(contents.includes("mask-runtime:***")).toBe(true);
        expect(contents.some((content) => content.includes(runtimeMask))).toBe(false);
        expect(delivered.end?.durable).toBe(rows.length);
        expect(viewer.rows.findIndex((row) => row.c === LIVE)).toBeGreaterThanOrEqual(
          backfillCount,
        );
        note(
          `run ${runId}: stock masking, ${backfillCount} backfill rows, ${rows.length} identical stored/live rows, ${delivered.frames} frames`,
        );
      } finally {
        db.close();
      }
    } finally {
      viewer?.close();
      await gate.close();
    }
  });

  for (const pair of ARTIFACT_PAIRS)
    it(`uploads and downloads artifacts with the stock actions, ${pair.upload.split(" # ")[1]} and ${pair.download.split(" # ")[1]}`, async () => {
      const name = `${WORKFLOW_NAME}-artifacts-${pair.label}`;
      const { runId, run, jobs } = await runWorkflow(
        name,
        artifactWorkflow(name, pair),
        undefined,
        {
          image: RUNNER_GIT_IMAGE,
        },
      );
      const back = await readBack(runId, jobs[0]?.id as number);
      expect(run.conclusion, shown(back.text)).toBe("success");
      expect(back.text).toContain(ARTIFACTS_EQUAL);
      if (pair.label === "v7") expect(back.text).toContain(RAW_EQUAL);
    });

  it("refuses the stock upload action when the runner's patch_actions is off", async () => {
    const name = `${WORKFLOW_NAME}-unpatched`;
    const pair = ARTIFACT_PAIRS[1];
    const { runId, run, jobs } = await runWorkflow(name, artifactWorkflow(name, pair), undefined, {
      image: RUNNER_GIT_IMAGE,
      config: "/data/config-unpatched.yaml",
    });
    const back = await readBack(runId, jobs[0]?.id as number);
    expect(run.conclusion).toBe("failure");
    expect(back.text).toContain("GHESNotSupportedError");
    expect(back.text).not.toContain(ARTIFACTS_EQUAL);
  });

  it("never gave it a fork's job, approved, or a public repository's job", async () => {
    // Each run above polled with both denied jobs queued and took only its own job.
    const { results: tasks } = await queryDirectory(forge, "SELECT run_id FROM ci_tasks");
    expect(tasks.map((t) => t.run_id)).not.toContain(forkRun);
    expect(tasks.map((t) => t.run_id)).not.toContain(publicRun);
    expect(completedRuns.size).toBe(7);
    expect(tasks.map((task) => task.run_id).sort()).toEqual([...completedRuns].sort());
    for (const [repo, runId] of [
      ["base", forkRun],
      ["pub", publicRun],
    ] as const) {
      const { jobs } = await owner.api.call("actions.runs.jobs.list", {
        owner: org,
        repo,
        run_id: runId,
      });
      expect(jobs).toMatchObject([{ status: "queued", waiting_for: null }]);
      expect(await pending(runId)).toEqual([]);
    }
  });
});
