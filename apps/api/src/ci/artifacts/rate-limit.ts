/**
 * The `RATE_LIMIT_ARTIFACT` bucket of a task's artifact calls: the run and
 * the task, both verified (a runtime token's, or a blob URL's signed run and
 * `t`). Task numbers count per run, so the run keeps two runs apart.
 */
export const artifactRateKey = (run: string, task: number): string => `${run}:${task}`;

export async function artifactCallAdmitted(
  env: { readonly RATE_LIMIT_ARTIFACT: RateLimit },
  run: string,
  task: number,
): Promise<boolean> {
  return (await env.RATE_LIMIT_ARTIFACT.limit({ key: artifactRateKey(run, task) })).success;
}
