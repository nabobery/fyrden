export interface Environment {
  readonly id: number;
  readonly name: string;
  readonly updated_at: string;
  readonly deployment_branch_policy: {
    readonly protected_branches: boolean;
    readonly custom_branch_policies: boolean;
  } | null;
}

export type PolicyChoice = "all" | "protected" | "custom";

export function policyOf(env: Pick<Environment, "deployment_branch_policy">): PolicyChoice {
  const p = env.deployment_branch_policy;
  if (!p) return "all";
  return p.protected_branches ? "protected" : "custom";
}

export const POLICIES: readonly { value: PolicyChoice; label: string; hint: string }[] = [
  { value: "all", label: "All refs", hint: "Any branch or tag may deploy." },
  {
    value: "protected",
    label: "Protected branches only",
    hint: "Branches an active ruleset protects: one that applies to everyone and can refuse an update or a deletion. While no ruleset does so, every branch may deploy.",
  },
  {
    value: "custom",
    label: "Selected branches and tags",
    hint: "Only refs matching the name patterns below.",
  },
];

export function policyBody(choice: PolicyChoice) {
  return choice === "all"
    ? null
    : { protected_branches: choice === "protected", custom_branch_policies: choice === "custom" };
}
