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
 * How many jobs one complete `GET …/runs/{id}/jobs` traversal lists.
 * Undefined unless every page has a `jobs` list whose jobs have ids, every
 * page but the last a string `next_cursor` and the last `next_cursor: null`,
 * and no job is listed twice.
 */
export function completeJobCount(pages: readonly unknown[]): number | undefined {
  const ids = new Set<string>();
  for (const [i, page] of pages.entries()) {
    const { jobs, next_cursor: cursor } = (page ?? {}) as { jobs?: unknown; next_cursor?: unknown };
    if (!Array.isArray(jobs)) return undefined;
    const last = i === pages.length - 1;
    if (last ? cursor !== null : typeof cursor !== "string" || cursor === "") return undefined;
    for (const job of jobs) {
      const id = idOf(job);
      if (id === undefined || ids.has(id)) return undefined;
      ids.add(id);
    }
  }
  return pages.length === 0 ? undefined : ids.size;
}
