import { z } from "zod";

export const ACTOR_TYPES = ["user", "agent", "unknown"] as const;

/** A user or agent an answer names, with its handle as of the answer. */
export const ActorSummary = z.object({
  id: z.string(),
  login: z
    .string()
    .nullable()
    .describe(
      "Fyrden: its handle now; null (with `type` `unknown`) when the principal is deleted, being deleted or not found.",
    ),
  type: z.enum(ACTOR_TYPES),
});
export type ActorSummary = z.infer<typeof ActorSummary>;

/** The name of the summaries that go with an answer's `performed_via_agents`. */
export const AGENT_ACTORS_FIELD = "performed_via_agent_actors";

export const PerformedViaAgentActors = z
  .array(ActorSummary)
  .describe("Fyrden: the agents of `performed_via_agents`, in the same order, with their handles.");
