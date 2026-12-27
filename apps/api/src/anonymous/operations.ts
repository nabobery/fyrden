import type { getRepo, OperationDef } from "@fyrden/api-contract";
import { publicDetailsOf } from "../anonymous/access.js";
import { chargeRepositoryOwner } from "../costs/payer.js";
import {
  type AnonymousOpContext,
  type AnonymousOpHandler,
  OperationError,
  type OpHandler,
} from "../ops/execute.js";
import { defaultBranchOf, resolveRepo } from "../repos/directory.js";
import { repoOutput, starCounts } from "../repos/output.js";
import { PublicReads } from "../repos/public-reads.js";
import { publicReader } from "./reader.js";

/**
 * `repos.get` for an anonymous caller, while the repository's object has it
 * public now: its visibility is never a cached directory entry's say. The
 * owner and name are the directory's, so they may lag a rename or transfer
 * by up to its cache bound. A private repository, a missing one and one
 * whose lookups fail answer the same 404.
 */
async function getPublicRepo(
  { env, log, metrics }: AnonymousOpContext,
  { owner, repo }: { owner: string; repo: string },
) {
  const notFound = new OperationError(
    404,
    "repo_not_found",
    `No repository ${owner}/${repo} was found.`,
  );
  let entry: Awaited<ReturnType<typeof resolveRepo>>;
  let stars: Map<string, number>;
  try {
    entry = await resolveRepo(env, owner, repo, { metrics });
    if (!entry) throw notFound;
    // Counted before the object says it is public: no star given after it was made private shows.
    stars = await starCounts(env.DIRECTORY.withSession(), [entry.id], metrics);
  } catch (error) {
    if (error === notFound) throw notFound;
    log.warn("an anonymous repository lookup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw notFound;
  }
  const details = await publicDetailsOf(env, entry.id, metrics, log);
  if (!details) throw notFound;
  chargeRepositoryOwner(details.ownerId);
  return {
    ...repoOutput(
      { ...entry, visibility: "public" },
      {
        defaultBranch: defaultBranchOf(details.headTarget),
        description: details.description,
        parentVisible: false,
        stars: stars.get(entry.id) ?? 0,
      },
    ),
    source_id: null,
    permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
  };
}

export const ANONYMOUS_HANDLERS: Readonly<Record<string, AnonymousOpHandler<OperationDef>>> = {
  "repos.get": getPublicRepo satisfies AnonymousOpHandler<
    typeof getRepo
  > as AnonymousOpHandler<OperationDef>,
};

/**
 * A `publicRead` operation's own handler, for an anonymous caller: run as
 * `publicReader`, its answer (a refusal included) stands only when the
 * handler let the repository in as a public read and the repository is
 * still public at the count it was let in at (`PublicReads.stand`). Any
 * other outcome is the 404 a private or missing repository gets.
 */
export function asPublicReader(handler: OpHandler<OperationDef>): AnonymousOpHandler<OperationDef> {
  return async (ctx, input) => {
    const { owner, repo } = input as { owner: string; repo: string };
    const notFound = new OperationError(
      404,
      "repo_not_found",
      `No repository ${owner}/${repo} was found.`,
    );
    const publicReads = new PublicReads();
    const auth = publicReader();
    const stands = async () =>
      !publicReads.empty && (await publicReads.stand(ctx.env, ctx.metrics));
    let output: Awaited<ReturnType<typeof handler>>;
    try {
      output = await handler(
        {
          env: ctx.env,
          auth,
          authState: {
            record: auth,
            mode: "read",
            verifyForWrite: async () => ({ ok: false, reason: "revoked" }),
          },
          clientIp: ctx.caller.clientIp,
          log: ctx.log,
          metrics: ctx.metrics,
          requestId: ctx.requestId,
          requestHost: ctx.requestHost,
          requestOrigin: ctx.requestOrigin,
          publicReads,
          waitUntil: ctx.waitUntil,
        },
        input,
      );
    } catch (error) {
      if (!(await stands())) {
        if (!(error instanceof OperationError))
          ctx.log.warn("an anonymous public read failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        throw notFound;
      }
      throw error;
    }
    if (!(await stands())) throw notFound;
    return output as Awaited<ReturnType<AnonymousOpHandler<OperationDef>>>;
  };
}
