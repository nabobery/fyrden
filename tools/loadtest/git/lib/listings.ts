const idOf = (item: unknown): string | undefined => {
  const id = (item as { id?: unknown } | null)?.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
};

const runsOf = (page: unknown): readonly unknown[] | undefined => {
  const runs = (page as { workflow_runs?: unknown } | null)?.workflow_runs;
  return Array.isArray(runs) ? runs : undefined;
};

export function firstRunId(page: unknown): string | undefined {
  return idOf(runsOf(page)?.[0]);
}

export function listsRun(page: unknown, runId: string): boolean {
  return runsOf(page)?.some((run) => idOf(run) === runId) ?? false;
}

export function runErrors(detail: unknown, runId: string): string[] | undefined {
  const errors = (detail as { errors?: unknown } | null)?.errors;
  if (idOf(detail) !== runId || !Array.isArray(errors)) return undefined;
  const messages: string[] = [];
  for (const error of errors) {
    if (typeof error?.message !== "string") return undefined;
    messages.push(error.message);
  }
  return messages;
}

/**
 * How many jobs one complete `GET …/runs/{id}/jobs` traversal lists.
 * Undefined unless every page has a `jobs` list whose jobs have ids, every
 * page but the last a string `next_cursor` and the last `next_cursor: null`,
 * and at most `maxJobs` distinct jobs are listed, each once.
 */
export function completeJobCount(pages: readonly unknown[], maxJobs: number): number | undefined {
  const ids = new Set<string>();
  for (const [i, page] of pages.entries()) {
    const { jobs, next_cursor: cursor } = (page ?? {}) as { jobs?: unknown; next_cursor?: unknown };
    if (!Array.isArray(jobs)) return undefined;
    const last = i === pages.length - 1;
    if (last ? cursor !== null : typeof cursor !== "string" || cursor === "") return undefined;
    for (const job of jobs) {
      const id = idOf(job);
      if (id === undefined || ids.has(id) || ids.size >= maxJobs) return undefined;
      ids.add(id);
    }
  }
  return pages.length === 0 ? undefined : ids.size;
}
