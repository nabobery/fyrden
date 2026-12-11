const idOf = (item: unknown): string | undefined => {
  const id = (item as { id?: unknown } | null)?.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
};

const runsOf = (page: unknown): readonly unknown[] | undefined => {
  const runs = (page as { workflow_runs?: unknown } | null)?.workflow_runs;
  return Array.isArray(runs) ? runs : undefined;
};

/** The id of the first run a `GET …/actions/runs` answer lists. */
export function firstRunId(page: unknown): string | undefined {
  return idOf(runsOf(page)?.[0]);
}

/** Whether a `GET …/actions/runs` answer lists the run `runId`. */
export function listsRun(page: unknown, runId: string): boolean {
  return runsOf(page)?.some((run) => idOf(run) === runId) ?? false;
}

/**
 * How many different jobs the pages of one `GET …/runs/{id}/jobs` traversal
 * list; undefined when a page has no `jobs` list or a job no id.
 */
export function uniqueJobCount(pages: readonly unknown[]): number | undefined {
  const ids = new Set<string>();
  for (const page of pages) {
    const jobs = (page as { jobs?: unknown } | null)?.jobs;
    if (!Array.isArray(jobs)) return undefined;
    for (const job of jobs) {
      const id = idOf(job);
      if (id === undefined) return undefined;
      ids.add(id);
    }
  }
  return ids.size;
}
