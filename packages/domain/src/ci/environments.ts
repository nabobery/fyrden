/*
 * Deployment environments: their names, limits and deployment branch and tag
 * policies, as GitHub's (verified:
 * https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments
 * and https://docs.github.com/en/rest/deployments/environments).
 */

/** GitHub's: "An environment name may not exceed 255 characters". */
export const MAX_ENVIRONMENT_NAME_LENGTH = 255;
/** Environments one repository has at most (Fyrden's; GitHub states none). Proposed. */
export const MAX_REPO_ENVIRONMENTS = 100;
export const MAX_ENVIRONMENT_SECRETS = 100;
export const MAX_ENVIRONMENT_VARIABLES = 100;
/**
 * UTF-8 bytes of names and values one environment's variables hold together
 * (Fyrden's: GitHub leaves environment variables out of its 256 KB budget). Proposed.
 */
export const MAX_ENVIRONMENT_VARIABLES_BYTES = 256 * 1024;
/** Branch and tag name patterns one environment has at most (Fyrden's; GitHub states none). Proposed. */
export const MAX_ENVIRONMENT_BRANCH_POLICIES = 100;
export const MAX_DEPLOYMENT_PATTERN_LENGTH = 255;

const CONTROL = /\p{Cc}/u;
// In `u` mode a surrogate pair is one character, so this finds only an unpaired one.
const LONE_SURROGATE = /[\ud800-\udfff]/u;

/**
 * An environment's name as stored (NFC) and its key, under which names that
 * differ only in case are one environment (GitHub: "Environment names are not
 * case sensitive"); undefined when the name is not allowed: empty, longer than
 * `MAX_ENVIRONMENT_NAME_LENGTH` characters, padded with spaces, holding a
 * control character or an unpaired surrogate (no URL can carry one), or `.` or
 * `..` (a URL path holding one names another resource).
 */
export function environmentName(input: string): { name: string; key: string } | undefined {
  const name = input.normalize("NFC");
  if (name.length === 0 || name.trim() !== name || CONTROL.test(name)) return undefined;
  if (LONE_SURROGATE.test(name) || name === "." || name === "..") return undefined;
  if ([...name].length > MAX_ENVIRONMENT_NAME_LENGTH) return undefined;
  return { name, key: foldCase(name) };
}

/**
 * Upper then lower case, until the text stops changing: one key for every
 * spelling of a letter with several lower forms (σ and ς) or whose upper form
 * is longer (ẞ, ß and SS).
 */
function foldCase(text: string): string {
  let key = text.normalize("NFC");
  for (let round = 0; round < 4; round++) {
    const next = key.toUpperCase().toLowerCase().normalize("NFC");
    if (next === key) break;
    key = next;
  }
  return key;
}

/**
 * Which refs may deploy to an environment: every one, protected branches
 * only, or those its branch and tag name patterns match.
 */
export type BranchPolicy = "all" | "protected" | "custom";

/** GitHub's `deployment_branch_policy`: null for every ref. */
export interface DeploymentBranchPolicy {
  readonly protected_branches: boolean;
  readonly custom_branch_policies: boolean;
}

/** The policy GitHub's object names; undefined when both flags are alike, which GitHub refuses. */
export function branchPolicyOf(
  given: DeploymentBranchPolicy | null | undefined,
): BranchPolicy | undefined {
  if (!given) return "all";
  if (given.protected_branches === given.custom_branch_policies) return undefined;
  return given.protected_branches ? "protected" : "custom";
}

export function branchPolicyOut(policy: BranchPolicy): DeploymentBranchPolicy | null {
  if (policy === "all") return null;
  return {
    protected_branches: policy === "protected",
    custom_branch_policies: policy === "custom",
  };
}

/**
 * A branch or tag name pattern as stored, or undefined when it is empty, too
 * long, or holds a control character or an unpaired surrogate.
 */
export function deploymentPattern(input: string): string | undefined {
  if (input.length === 0 || CONTROL.test(input) || LONE_SURROGATE.test(input)) return undefined;
  if ([...input].length > MAX_DEPLOYMENT_PATTERN_LENGTH) return undefined;
  return input;
}
