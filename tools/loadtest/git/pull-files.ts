import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tokenFor } from "../api/tokens.js";
import { count } from "./lib/config.ts";
import { call, json, openPull } from "./lib/forge.ts";
import type { Threshold } from "./lib/report.ts";
import { ensureDir, runScenario } from "./lib/scenario.ts";
import { summarize } from "./lib/stats.ts";

/** The most files `pulls.files.list` lists (`packages/api-contract/ops/pulls.ts`). */
const LISTED_FILES_LIMIT = 3000;
const FILES_PER_DIRECTORY = 100;

const settings = {
  prFiles: count(process.env, "FYRDEN_LOADTEST_PR_FILES", 300),
  prPageSize: count(process.env, "FYRDEN_LOADTEST_PR_PAGE_SIZE", 100),
  renders: count(process.env, "FYRDEN_LOADTEST_RENDERS", 3),
};
if (settings.prFiles > LISTED_FILES_LIMIT)
  throw new Error(`FYRDEN_LOADTEST_PR_FILES must be at most ${LISTED_FILES_LIMIT}`);
if (settings.prPageSize > 100) throw new Error("FYRDEN_LOADTEST_PR_PAGE_SIZE must be at most 100");

const thresholds: readonly Threshold[] = [
  { metric: "render.failed", atMost: 0, source: "every request must succeed" },
  { metric: "files.missing", atMost: 0, source: "every changed file must be listed" },
  {
    metric: "files.truncated",
    atMost: 0,
    source: "at most 3,000 files changed, which the listing holds whole",
  },
  { metric: "page.p95_ms", below: 2000, source: "starting value to tune" },
  { metric: "render.p95_ms", below: 30_000, source: "starting value to tune" },
];

interface FilesPage {
  readonly files: readonly { filename: string; patch?: string; patch_omitted?: string }[];
  readonly truncated: boolean;
  readonly next_cursor: string | null;
}

interface Render {
  readonly ms: number;
  readonly pages: number;
  readonly pageMs: readonly number[];
  readonly listed: ReadonlySet<string>;
  readonly truncated: boolean;
  readonly patchOmitted: number;
  readonly error?: string;
}

const fileName = (i: number) =>
  `dir-${String(Math.floor(i / FILES_PER_DIRECTORY)).padStart(2, "0")}/file-${String(i).padStart(4, "0")}.txt`;
const content = (i: number, changed: boolean) =>
  `file ${i}\nline two\n${changed ? "changed" : "original"} line three\nline four\n`;

await runScenario("pull-files", thresholds, async (context) => {
  const { git } = context;
  const repo = await context.repo("prfiles");
  const work = await ensureDir(join(context.scratch, "work"));
  await git.must(["init", "-q", "-b", "main", work], context.scratch);
  const write = async (changed: boolean) => {
    for (let i = 0; i < settings.prFiles; i++) {
      const path = join(work, fileName(i));
      if (i % FILES_PER_DIRECTORY === 0) await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, content(i, changed));
    }
    await git.must(["add", "-A"], work);
  };
  await write(false);
  await git.must(["commit", "-q", "-m", "base"], work);
  await git.must(["switch", "-q", "-c", "wide"], work);
  await write(true);
  await git.must(["commit", "-q", "-m", `change ${settings.prFiles} files`], work);
  await git.must(["push", "-q", "--", git.url(repo), "main:main", "wide:wide"], work);
  const number = await openPull(context.target, repo, "wide", "main");
  const pull = `/repos/${repo}/pulls/${number}`;

  const render = async (n: number): Promise<Render> => {
    const as = { origin: context.target.origin, token: tokenFor(context.target.tokens, n) };
    const started = performance.now();
    const pageMs: number[] = [];
    const listed = new Set<string>();
    let truncated = false;
    let patchOmitted = 0;
    let pages = 0;
    const done = (error?: string): Render => ({
      ms: performance.now() - started,
      pages,
      pageMs,
      listed,
      truncated,
      patchOmitted,
      ...(error !== undefined && { error }),
    });
    for (const head of [pull, `${pull}/commits?per_page=100`]) {
      const res = await call(as, "GET", head);
      if (res.status !== 200) return done(`GET ${head.split("?")[0]}: HTTP ${res.status}`);
    }
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ per_page: String(settings.prPageSize) });
      if (cursor) query.set("cursor", cursor);
      const res = await call(as, "GET", `${pull}/files?${query}`);
      pages++;
      pageMs.push(res.ms);
      if (res.status !== 200) return done(`GET files page ${pages}: HTTP ${res.status}`);
      const page = json<FilesPage>(res);
      for (const file of page.files) {
        listed.add(file.filename);
        if (file.patch === undefined) patchOmitted++;
      }
      truncated ||= page.truncated;
      cursor = page.next_cursor;
    } while (cursor);
    return done();
  };

  const renders: Render[] = [];
  for (let n = 0; n < settings.renders; n++) renders.push(await render(n));
  const expected = Array.from({ length: settings.prFiles }, (_, i) => fileName(i));
  const succeeded = renders.filter((r) => r.error === undefined);
  const missing = succeeded.map((r) => expected.filter((f) => !r.listed.has(f)).length);
  const total = summarize(succeeded.map((r) => r.ms));
  const page = summarize(renders.flatMap((r) => r.pageMs));
  return {
    settings,
    values: {
      "render.count": renders.length,
      "render.failed": renders.length - succeeded.length,
      "render.p50_ms": total.p50,
      "render.p95_ms": total.p95,
      "render.max_ms": total.max,
      "render.pages": Math.max(0, ...succeeded.map((r) => r.pages)),
      "page.count": page.count,
      "page.p50_ms": page.p50,
      "page.p95_ms": page.p95,
      "page.max_ms": page.max,
      "files.listed": succeeded.length === 0 ? 0 : Math.min(...succeeded.map((r) => r.listed.size)),
      "files.missing": succeeded.length === 0 ? settings.prFiles : Math.max(...missing),
      "files.truncated": succeeded.some((r) => r.truncated) ? 1 : 0,
      "files.patch_omitted": Math.max(0, ...succeeded.map((r) => r.patchOmitted)),
    },
    errors: renders.flatMap((r) => (r.error === undefined ? [] : [r.error])).slice(0, 3),
  };
});
