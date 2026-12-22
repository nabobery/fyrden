import { z } from "zod";

export const ACTOR_TYPES = ["user", "agent", "unknown"] as const;

export const ActorSummary = z.object({
  id: z.string(),
  login: z
    .string()
    .nullable()
    .describe(
      "Fyrden: its handle now; null (with `type` `unknown`) when the principal is deleted, being deleted or not found, or when its handle could not be read while answering a change that was made.",
    ),
  type: z.enum(ACTOR_TYPES),
});
export type ActorSummary = z.infer<typeof ActorSummary>;

export const AGENT_ACTORS_FIELD = "performed_via_agent_actors";

export const PerformedViaAgentActors = z
  .array(ActorSummary)
  .describe("Fyrden: the agents of `performed_via_agents`, in the same order, with their handles.");
