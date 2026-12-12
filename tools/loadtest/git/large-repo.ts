import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { count } from "./lib/config.ts";
import type { Threshold } from "./lib/report.ts";
import { ensureDir, runScenario, tally, timeAll, timedValues } from "./lib/scenario.ts";
import { splitEvenly } from "./lib/stats.ts";

const settings = {
  files: count(process.env, "FYRDEN_LOADTEST_FILES", 200),
  fileKb: count(process.env, "FYRDEN_LOADTEST_FILE_KB", 4),
  commits: count(process.env, "FYRDEN_LOADTEST_COMMITS", 2),
  clients: count(process.env, "FYRDEN_LOADTEST_CLIENTS", 2),
};
if (settings.commits > settings.files)
  throw new Error("FYRDEN_LOADTEST_COMMITS must be at most FYRDEN_LOADTEST_FILES");
const filesPerCommit = splitEvenly(settings.files, settings.commits);

const thresholds: readonly Threshold[] = [
  { metric: "push.failed", atMost: 0, source: "every request must succeed" },
  { metric: "clone.failed", atMost: 0, source: "every request must succeed" },
  { metric: "push.p95_ms", below: 30_000, source: "starting value to tune" },
  { metric: "clone.p95_ms", below: 30_000, source: "starting value to tune" },
];

await runScenario("large-repo", thresholds, async (context) => {
  const { git } = context;
  const repo = await context.repo("large");
  const work = await ensureDir(join(context.scratch, "work"));
  await git.must(["init", "-q", "-b", "main", work], context.scratch);
  const pushes = [];
  let written = 0;
  for (const [c, files] of filesPerCommit.entries()) {
    const dir = await ensureDir(join(work, `part-${c}`));
    for (let f = 0; f < files; f++, written++)
      await writeFile(join(dir, `file-${f}.bin`), randomBytes(settings.fileKb * 1024));
    await git.must(["add", "-A"], work);
    await git.must(["commit", "-q", "-m", `part ${c}`], work);
    pushes.push(await git.run(["push", "-q", "--", git.url(repo), "main:main"], work));
  }
  const pushed = tally(pushes);
  const clones = await timeAll(context, settings.clients, (i) => ({
    args: [
      "clone",
      "-q",
      "--no-checkout",
      "--",
      git.url(repo),
      join(context.scratch, `clone-${i}`),
    ],
    cwd: context.scratch,
  }));
  return {
    settings,
    values: {
      "repo.files": written,
      "repo.content_bytes": written * settings.fileKb * 1024,
      ...timedValues("push", pushed),
      ...timedValues("clone", clones),
    },
    errors: [...pushed.errors, ...clones.errors],
  };
});
