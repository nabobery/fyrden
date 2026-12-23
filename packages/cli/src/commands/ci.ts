import type { OutputOf } from "@fyrden/sdk";
import { oneOf, optionalNumber, pageInput, stringFlag, wholeNumber } from "../user/args.ts";
import { type Context, type Group, PAGE_FLAGS, PAGE_SYNOPSIS } from "../user/command.ts";
import { CliError } from "../user/errors.ts";
import { blocks, fence, fields, iso, nextPage, plain, section, table } from "../user/markdown.ts";

type LogPage = OutputOf<"actions.runs.jobs.logs.read">;
type LogRow = LogPage["rows"][number];

const RUN_STATUSES = [
  "completed",
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "success",
  "timed_out",
  "in_progress",
  "queued",
  "requested",
  "waiting",
  "pending",
] as const;

const MAX_LOG_ROWS = 100_000;
const MAX_LOG_PAGES = 100;

async function runTarget(ctx: Context) {
  const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
  const run_id = ctx.positionals[0] as string;
  return { client, ref, run_id };
}

function attempt(ctx: Context) {
  const value = optionalNumber(ctx.args, "--attempt", 1, Number.MAX_SAFE_INTEGER);
  return value === undefined ? {} : { attempt: value };
}

export interface LogLine {
  readonly i: number;
  readonly text: string;
}

/**
 * Rows with each row's pieces joined into one, so a value split across pieces (a token the
 * output must redact) is whole; a row still unfinished, or begun mid-row, stays a piece.
 */
export function joinRows(rows: readonly LogRow[]): LogRow[] {
  const joined: LogRow[] = [];
  for (const row of rows) {
    const last = joined[joined.length - 1];
    if ("o" in row && last && "o" in last && !last.end && last.i === row.i)
      joined[joined.length - 1] = { ...last, c: last.c + row.c, end: row.end };
    else joined.push({ ...row });
  }
  return joined.map((row) =>
    "o" in row && row.o === 0 && row.end ? { i: row.i, t: row.t, c: row.c } : row,
  );
}

export function logLines(rows: readonly LogRow[]): LogLine[] {
  return joinRows(rows).map((row) => {
    if ("omitted" in row) return { i: row.i, text: `[row ${row.i} omitted: ${row.bytes} bytes]` };
    return { i: row.i, text: "o" in row && row.o > 0 ? `…${row.c}` : row.c };
  });
}

function unfinished(rows: readonly LogRow[]): boolean {
  const last = rows[rows.length - 1];
  return last !== undefined && "o" in last && !last.end;
}

export const ciGroup: Group = {
  name: "ci",
  summary: "Workflow runs: list and view them, cancel or re-run one, and read a job's log.",
  subcommands: {
    list: {
      summary: "the repository's workflow runs, newest first (actions.runs.list)",
      synopsis: `[--branch NAME] [--status STATUS] [--sha SHA] ${PAGE_SYNOPSIS}`,
      flags: { "--branch": "string", "--status": "string", "--sha": "string", ...PAGE_FLAGS },
      async run(ctx) {
        const status = oneOf(stringFlag(ctx.args, "--status"), "--status", RUN_STATUSES);
        const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
        const branch = stringFlag(ctx.args, "--branch");
        const sha = stringFlag(ctx.args, "--sha");
        const page = await client.call("actions.runs.list", {
          ...ref,
          ...(branch !== undefined && { branch }),
          ...(status !== undefined && { status }),
          ...(sha !== undefined && { head_sha: sha }),
          ...pageInput(ctx.args),
        });
        return {
          data: page,
          markdown: blocks(
            table(
              ["Run", "Workflow", "Title", "Branch", "Event", "Status", "Conclusion", "Created"],
              page.workflow_runs.map((r) => [
                r.id,
                r.name,
                r.display_title,
                r.head_branch,
                r.event,
                r.status,
                r.conclusion,
                iso(r.created_at),
              ]),
            ),
            nextPage(page.next_cursor),
          ),
        };
      },
    },
    view: {
      summary: "a workflow run and its jobs (actions.runs.get, actions.runs.jobs.list)",
      positionals: ["run-id"],
      synopsis: "[--attempt N]",
      flags: { "--attempt": "string" },
      async run(ctx) {
        const { client, ref, run_id } = await runTarget(ctx);
        const asked = optionalNumber(ctx.args, "--attempt", 1, Number.MAX_SAFE_INTEGER);
        const run = await client.call("actions.runs.get", { ...ref, run_id });
        const jobsAttempt = asked ?? run.run_attempt;
        const jobs = await client.call("actions.runs.jobs.list", {
          ...ref,
          run_id,
          per_page: 100,
          attempt: jobsAttempt,
        });
        return {
          data: { run, jobsAttempt, jobs },
          markdown: blocks(
            `# ${run.name}: ${run.display_title}`,
            fields([
              ["Run", run.id],
              ["Current attempt", run.run_attempt],
              ["Status", run.status],
              ["Conclusion", run.conclusion],
              ["Event", run.event],
              ["Branch", run.head_branch],
              ["Commit", run.head_sha],
              ["Workflow file", run.path],
              ["Pull request", run.pull_request ? `#${run.pull_request.number}` : undefined],
              ["Approval", run.approval?.state],
              ["Created", iso(run.created_at)],
              ["Completed", run.completed_at === null ? undefined : iso(run.completed_at)],
            ]),
            run.errors.length > 0
              ? section(
                  "Workflow errors",
                  table(
                    ["Path", "Line", "Column", "Code", "Message"],
                    run.errors.map((e) => [e.path, e.line, e.column, e.code, e.message]),
                  ),
                )
              : undefined,
            section(
              `Jobs (attempt ${jobsAttempt})`,
              blocks(
                table(
                  ["Job", "Name", "Status", "Conclusion", "Started", "Completed"],
                  jobs.jobs.map((j) => [
                    j.id,
                    j.name,
                    j.waiting_for ? `${j.status} (waiting for ${j.waiting_for})` : j.status,
                    j.conclusion,
                    iso(j.started_at),
                    iso(j.completed_at),
                  ]),
                ),
                jobs.next_cursor ? "More than 100 jobs: the first 100 are listed." : undefined,
              ),
            ),
          ),
        };
      },
    },
    cancel: {
      summary: "cancel a workflow run (actions.runs.cancel)",
      positionals: ["run-id"],
      synopsis: "[--attempt N]",
      flags: { "--attempt": "string" },
      async run(ctx) {
        const { client, ref, run_id } = await runTarget(ctx);
        const result = await client.call("actions.runs.cancel", {
          ...ref,
          run_id,
          ...attempt(ctx),
        });
        return { data: result, markdown: `Cancelling run ${run_id}.` };
      },
    },
    rerun: {
      summary: "run every job of a completed run again (actions.runs.rerun)",
      positionals: ["run-id"],
      synopsis: "[--attempt N]",
      flags: { "--attempt": "string" },
      async run(ctx) {
        const { client, ref, run_id } = await runTarget(ctx);
        const result = await client.call("actions.runs.rerun", { ...ref, run_id, ...attempt(ctx) });
        return {
          data: result,
          markdown: `Re-running run ${run_id} as attempt ${result.run_attempt}.`,
        };
      },
    },
    logs: {
      summary:
        "a job's log rows as stored so far (actions.runs.jobs.logs.read): from the start, a row, the last rows or a cursor",
      positionals: ["run-id", "job-id"],
      synopsis:
        "[--from ROW | --tail ROWS | --cursor CURSOR] [--max-rows N (default 10000)] [--max-pages N (default 20)]",
      flags: {
        "--from": "string",
        "--tail": "string",
        "--cursor": "string",
        "--max-rows": "string",
        "--max-pages": "string",
      },
      async run(ctx) {
        const job_id = wholeNumber(
          ctx.positionals[1] as string,
          "<job-id>",
          0,
          Number.MAX_SAFE_INTEGER,
        );
        const from = optionalNumber(ctx.args, "--from", 0, Number.MAX_SAFE_INTEGER);
        const tail = optionalNumber(ctx.args, "--tail", 1, MAX_LOG_ROWS);
        const startCursor = stringFlag(ctx.args, "--cursor");
        if ([from, tail, startCursor].filter((v) => v !== undefined).length > 1)
          throw new CliError("usage", "give one of --from, --tail or --cursor");
        const maxRows = optionalNumber(ctx.args, "--max-rows", 1, MAX_LOG_ROWS) ?? 10_000;
        const maxPages = optionalNumber(ctx.args, "--max-pages", 1, MAX_LOG_PAGES) ?? 20;
        const { client, ref, run_id } = await runTarget(ctx);
        const rows: LogRow[] = [];
        const seen = new Set<number>();
        let page: LogPage | undefined;
        let cursor = startCursor;
        let pages = 0;
        let stopped: "--max-rows" | "--max-pages" | undefined;
        for (;;) {
          page = await client.call("actions.runs.jobs.logs.read", {
            ...ref,
            run_id,
            job_id,
            ...(cursor !== undefined
              ? { cursor }
              : {
                  ...(from !== undefined && { from }),
                  ...(tail !== undefined && { tail }),
                }),
          });
          pages++;
          rows.push(...page.rows);
          for (const row of page.rows) seen.add(row.i);
          // A tail page is the log's end when it was read; its cursor follows rows printed since.
          if (tail !== undefined && pages === 1) break;
          // A page that moved no further, or one with no rows, has reached the end there is so far.
          if (page.rows.length === 0 || !page.next_cursor || page.next_cursor === cursor) break;
          cursor = page.next_cursor;
          // The page budget holds even mid-row: the cursor resumes at the piece's offset.
          if (pages >= maxPages) {
            stopped = "--max-pages";
            break;
          }
          if (unfinished(rows)) continue;
          if (seen.size >= maxRows) {
            stopped = "--max-rows";
            break;
          }
        }
        const all = logLines(rows);
        const lines = all.slice(0, maxRows);
        const lastShown = lines[lines.length - 1]?.i;
        // Rows read but not shown would be skipped by the page's cursor: continue from the first.
        const dropped = all.length > maxRows;
        const nextFrom = dropped ? (all[maxRows] as LogLine).i : null;
        const nextCursor = dropped ? null : page.next_cursor;
        const finalPage = page;
        return {
          data: {
            state: page.state,
            end: page.end,
            next_cursor: nextCursor,
            next_from: nextFrom,
            rows: joinRows(
              dropped ? rows.filter((row) => lastShown !== undefined && row.i <= lastShown) : rows,
            ),
          },
          markdown: () =>
            blocks(
              `# Run ${run_id} job ${job_id} log (${finalPage.state}, ${finalPage.end} rows stored)`,
              lines.length > 0
                ? fence(plain(lines.map((line) => line.text).join("\n")))
                : "_No rows yet._",
              dropped
                ? `Stopped at --max-rows ${maxRows}: continue with --from ${nextFrom}.`
                : nextCursor
                  ? stopped
                    ? `Stopped at ${stopped}: continue with --cursor ${nextCursor}.`
                    : `More rows may follow: continue with --cursor ${nextCursor}.`
                  : undefined,
            ),
        };
      },
    },
  },
};
