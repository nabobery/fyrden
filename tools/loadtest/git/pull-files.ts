import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tokenFor } from "../api/tokens.js";
import { count } from "./lib/config.ts";
import { call, json, openPull } from "./lib/forge.ts";
import { allPages } from "./lib/pager.ts";
import type { Threshold } from "./lib/report.ts";
import { ensureDir, runScenario } from "./lib/scenario.ts";
import { percentiles } from "./lib/stats.ts";

/** The most files `pulls.files.list` lists (`packages/api-contract/ops/pulls.ts`). */
const LISTED_FILES_LIMIT = 3000;
const FILES_PER_DIRECTORY = 100;

const settings = {
  prFiles: count(process.env, "FYRDEN_LOADTEST_PR_FILES", 300),
  prPageSize: count(process.env, "FYRDEN_LOADTEST_PR_PAGE_SIZE", 100),
  traversals: count(process.env, "FYRDEN_LOADTEST_TRAVERSALS", 3),
};
if (settings.prFiles > LISTED_FILES_LIMIT)
  throw new Error(`FYRDEN_LOADTEST_PR_FILES must be at most ${LISTED_FILES_LIMIT}`);
if (settings.prPageSize > 100) throw new Error("FYRDEN_LOADTEST_PR_PAGE_SIZE must be at most 100");

const thresholds: readonly Threshold[] = [
  { metric: "traversal.failed", atMost: 0, source: "every request must succeed" },
  { metric: "files.missing", atMost: 0, source: "every changed file must be listed" },
  {
    metric: "files.truncated",
    atMost: 0,
    source: "at most 3,000 files changed, which the listing holds whole",
  },
  { metric: "page.p95_ms", below: 2000, source: "starting value to tune" },
  { metric: "traversal.p95_ms", below: 30_000, source: "starting value to tune" },
];

interface FilesPage {
  readonly files: readonly { filename: string; patch?: string; patch_omitted?: string }[];
  readonly truncated: boolean;
  readonly next_cursor: string | null;
}

interface Traversal {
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

  const traverse = async (n: number): Promise<Traversal> => {
    const as = { origin: context.target.origin, token: tokenFor(context.target.tokens, n) };
    const started = performance.now();
    const pageMs: number[] = [];
    const listed = new Set<string>();
    let truncated = false;
    let patchOmitted = 0;
    let pages = 0;
    let error: string | undefined;
    const done = (): Traversal => ({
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
      if (res.status !== 200) {
        error = `GET ${head.split("?")[0]}: HTTP ${res.status}`;
        return done();
      }
    }
    const filesPage = async (cursor: string | undefined): Promise<FilesPage | undefined> => {
      const query = new URLSearchParams({ per_page: String(settings.prPageSize) });
      if (cursor) query.set("cursor", cursor);
      const res = await call(as, "GET", `${pull}/files?${query}`);
      pages++;
      if (res.status !== 200) {
        error = `GET files page ${pages}: HTTP ${res.status}`;
        return undefined;
      }
      let page: FilesPage;
      try {
        page = json<FilesPage>(res);
      } catch {
        error = `GET files page ${pages}: HTTP 200 with a body that is not JSON`;
        return undefined;
      }
      pageMs.push(res.ms);
      for (const file of page.files) {
        listed.add(file.filename);
        if (file.patch === undefined) patchOmitted++;
      }
      truncated ||= page.truncated;
      return page;
    };
    try {
      await allPages(filesPage);
    } catch (repeated) {
      error = (repeated as Error).message;
    }
    return done();
  };

  const traversals: Traversal[] = [];
  for (let n = 0; n < settings.traversals; n++) traversals.push(await traverse(n));
  const expected = Array.from({ length: settings.prFiles }, (_, i) => fileName(i));
  const succeeded = traversals.filter((t) => t.error === undefined);
  const missing = succeeded.map((t) => expected.filter((f) => !t.listed.has(f)).length);
  const pageMs = traversals.flatMap((t) => t.pageMs);
  return {
    settings,
    values: {
      "traversal.count": traversals.length,
      "traversal.failed": traversals.length - succeeded.length,
      ...percentiles(
        "traversal",
        succeeded.map((t) => t.ms),
      ),
      "traversal.pages": Math.max(0, ...succeeded.map((t) => t.pages)),
      "page.count": pageMs.length,
      ...percentiles("page", pageMs),
      "files.listed": succeeded.length === 0 ? 0 : Math.min(...succeeded.map((t) => t.listed.size)),
      "files.missing": succeeded.length === 0 ? settings.prFiles : Math.max(...missing),
      "files.truncated": succeeded.some((t) => t.truncated) ? 1 : 0,
      "files.patch_omitted": Math.max(0, ...succeeded.map((t) => t.patchOmitted)),
    },
    errors: traversals.flatMap((t) => (t.error === undefined ? [] : [t.error])).slice(0, 3),
  };
});
