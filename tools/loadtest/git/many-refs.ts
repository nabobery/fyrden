import { join } from "node:path";
import { count } from "./lib/config.ts";
import { type DirectInit, directRequest } from "./lib/direct.ts";
import { lsRefsRequest, readAdvertisement } from "./lib/pkt-line.ts";
import type { Threshold } from "./lib/report.ts";
import { type Context, runScenario, seedMain, tally } from "./lib/scenario.ts";
import { summarize } from "./lib/stats.ts";

const PUSH_REF_LIMIT = 10_000;
const settings = {
  refs: count(process.env, "FYRDEN_LOADTEST_REFS", 300),
  refBatch: count(process.env, "FYRDEN_LOADTEST_REF_BATCH", 5000),
  samples: count(process.env, "FYRDEN_LOADTEST_SAMPLES", 3),
};
if (settings.refBatch > PUSH_REF_LIMIT)
  throw new Error(`FYRDEN_LOADTEST_REF_BATCH must be at most ${PUSH_REF_LIMIT}`);

const REF_LINE_SOURCE =
  "a ref line is a 4-byte length, a 40-hex id, a space, a name of about 30 bytes and a newline: about 76; framing and capabilities are counted apart";

const thresholds: readonly Threshold[] = [
  { metric: "refs.push_failed", atMost: 0, source: "every request must succeed" },
  { metric: "ls_refs.missing", atMost: 0, source: "every ref must be advertised" },
  { metric: "receive_pack.missing", atMost: 0, source: "every ref must be advertised" },
  { metric: "ls_refs.p95_ms", below: 2000, source: "starting value to tune" },
  { metric: "receive_pack.p95_ms", below: 2000, source: "starting value to tune" },
  {
    metric: "ls_refs.bytes_per_ref",
    atMost: 128,
    source: REF_LINE_SOURCE,
  },
  { metric: "receive_pack.bytes_per_ref", atMost: 128, source: REF_LINE_SOURCE },
];

interface Sample {
  readonly ms: number;
  readonly bytes: number;
  readonly refBytes: number;
  readonly framingBytes: number;
  readonly names: readonly string[];
}

async function sample(context: Context, url: string, init: DirectInit): Promise<Sample> {
  const started = performance.now();
  const res = await directRequest(url, {
    ...init,
    headers: { ...init.headers, Authorization: context.git.authorization },
    timeoutMs: 120_000,
  });
  const body = new Uint8Array(res.body);
  const ms = performance.now() - started;
  if (res.status !== 200) throw new Error(`${init.method ?? "GET"} ${url}: HTTP ${res.status}`);
  return { ms, bytes: body.length, ...readAdvertisement(body) };
}

function measured(prefix: string, samples: readonly Sample[], expected: ReadonlySet<string>) {
  const s = summarize(samples.map((x) => x.ms));
  const most = (pick: (x: Sample) => number) => Math.max(...samples.map(pick));
  const missing = Math.max(
    ...samples.map((x) => {
      const seen = new Set(x.names);
      return [...expected].filter((name) => !seen.has(name)).length;
    }),
  );
  return {
    [`${prefix}.p50_ms`]: s.p50,
    [`${prefix}.p95_ms`]: s.p95,
    [`${prefix}.max_ms`]: s.max,
    [`${prefix}.bytes`]: most((x) => x.bytes),
    [`${prefix}.framing_bytes`]: most((x) => x.framingBytes),
    [`${prefix}.bytes_per_ref`]: most((x) => x.refBytes) / expected.size,
    [`${prefix}.missing`]: missing,
  };
}

await runScenario("many-refs", thresholds, async (context) => {
  const { git } = context;
  const repo = await context.repo("refs");
  const work = join(context.scratch, "work");
  await seedMain(context, repo, work);
  const head = (await git.must(["rev-parse", "HEAD"], work)).stdout.trim();
  const width = String(settings.refs).length;
  const batches: string[][] = [];
  for (let i = 0; i < settings.refs; i++) {
    const batch = Math.floor(i / settings.refBatch);
    const name = `refs/heads/load/${batch}/b${String(i).padStart(width, "0")}`;
    if (batch === batches.length) batches.push([]);
    batches[batch]?.push(name);
  }
  const pushes = [];
  for (const [n, batch] of batches.entries()) {
    const input = batch.map((ref) => `create ${ref} ${head}\n`).join("");
    await git.must(["update-ref", "--stdin"], work, input);
    const prefix = `refs/heads/load/${n}`;
    pushes.push(
      await git.run(
        ["push", "-q", "--atomic", "--", git.url(repo), `${prefix}/*:${prefix}/*`],
        work,
      ),
    );
  }
  const branches = batches.flat();
  const pushed = tally(pushes);
  const base = git.url(repo);
  const lsRefs: Sample[] = [];
  const receive: Sample[] = [];
  for (let i = 0; i < settings.samples; i++) {
    lsRefs.push(
      await sample(context, `${base}/git-upload-pack`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-git-upload-pack-request",
          Accept: "application/x-git-upload-pack-result",
          "Git-Protocol": "version=2",
        },
        body: lsRefsRequest([
          "symrefs",
          "peel",
          "ref-prefix HEAD",
          "ref-prefix refs/heads/",
          "ref-prefix refs/tags/",
        ]),
      }),
    );
    receive.push(await sample(context, `${base}/info/refs?service=git-receive-pack`, {}));
  }
  const all = new Set(["refs/heads/main", ...branches]);
  return {
    settings,
    values: {
      "refs.count": all.size,
      "refs.pushes": pushed.ms.length,
      "refs.push_failed": pushed.failed,
      "refs.push_total_ms": pushed.ms.reduce((a, b) => a + b, 0),
      ...measured("ls_refs", lsRefs, new Set(["HEAD", ...all])),
      ...measured("receive_pack", receive, all),
    },
    errors: pushed.errors,
  };
});
