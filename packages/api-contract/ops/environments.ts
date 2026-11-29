import {
  HANDLE_SHAPE,
  MAX_CI_VALUE_BYTES,
  MAX_DEPLOYMENT_PATTERN_LENGTH,
  MAX_ENVIRONMENT_BRANCH_POLICIES,
  MAX_ENVIRONMENT_NAME_LENGTH,
  MAX_ENVIRONMENT_SECRETS,
  MAX_ENVIRONMENT_VARIABLES,
  MAX_ENVIRONMENT_VARIABLES_BYTES,
  MAX_HANDLE_LENGTH,
  MAX_REPO_ENVIRONMENTS,
} from "@fyrden/domain";
import { z } from "zod";
import { defineOperation, NoContent } from "../src/op.js";
import { REPO_NAME_PATTERN } from "./repos.js";

/*
 * GitHub's deployment environments REST API: environments, their deployment
 * branch policies, secrets and variables (verified:
 * https://docs.github.com/en/rest/deployments/environments,
 * https://docs.github.com/en/rest/deployments/branch-policies,
 * https://docs.github.com/en/rest/actions/secrets and
 * https://docs.github.com/en/rest/actions/variables). Fyrden keeps no
 * protection rule but the deployment branch policy, makes no deployment
 * records, and its deviations are named in each description.
 */

const NOT_YET =
  "A workflow cannot name an environment yet (`jobs.<id>.environment` is refused), so its policy is stored but applied to no job.";

const Handle = z.string().min(1).max(MAX_HANDLE_LENGTH).regex(HANDLE_SHAPE);
const RepoInput = {
  owner: Handle.describe("The owner's handle."),
  repo: z.string().regex(REPO_NAME_PATTERN).describe("The repository's name."),
};
const EnvironmentName = z
  .string()
  .min(1)
  .max(4 * MAX_ENVIRONMENT_NAME_LENGTH)
  .describe(
    `The environment's name, URL-encoded in the path (\`/\` as \`%2F\`). At most ${MAX_ENVIRONMENT_NAME_LENGTH} characters, no control characters or unpaired surrogates, no spaces at either end, and not \`.\` or \`..\`; case is ignored.`,
  );
const EnvInput = { ...RepoInput, environment_name: EnvironmentName };

const NAME_RULE =
  "Letters, digits and `_`, not starting with a digit or `GITHUB_`; case is ignored, and names are stored and returned uppercase.";
const SecretName = z
  .string()
  .min(1)
  .max(255)
  .describe(`The secret's name. ${NAME_RULE} \`GITEA_TOKEN\` is refused (Fyrden).`);
const VariableName = z.string().min(1).max(255).describe(`The variable's name. ${NAME_RULE}`);
const VariableValue = z
  .string()
  .max(4 * MAX_CI_VALUE_BYTES)
  .describe(
    `The value. At most ${MAX_CI_VALUE_BYTES} bytes of UTF-8 (422 \`variable_too_large\`).`,
  );
const Time = z.string().describe("ISO 8601.");

const page = (max: number, fallback: number) => ({
  per_page: z.coerce
    .number()
    .int()
    .min(1)
    .default(fallback)
    .transform((n) => Math.min(n, max))
    .describe(`Page size, at most ${max}; a larger one is read as ${max}.`),
  page: z.coerce.number().int().min(1).max(1_000).default(1).describe("The page, from 1."),
});

const ADMIN =
  "Repository administrators only. 409 `repo_transferring` while a transfer moves the repository.";
const MISSING = "404 `environment_not_found` when the repository has no environment of the name.";
const FENCE =
  " 404 `environment_not_found` or `repo_not_found` when the environment or the repository is gone when the write commits; 409 `environment_changed` when the environment was deleted and made again meanwhile, or `repository_changed` when the repository left and came back: send it again.";
const NOT_CUSTOM =
  "Only for an environment whose `deployment_branch_policy` has `custom_branch_policies` set: otherwise 404 `branch_policies_not_custom`, as GitHub answers 404.";

const DeploymentBranchPolicy = z
  .object({
    protected_branches: z
      .boolean()
      .describe(
        "Only branches that an active branch ruleset protects may deploy (every branch when none is protected).",
      ),
    custom_branch_policies: z
      .boolean()
      .describe("Only refs that the environment's branch and tag name patterns match may deploy."),
  })
  .nullable();

const Environment = z.object({
  id: z.number().int().describe("Unique in the account; an environment made again gets a new one."),
  name: z.string(),
  url: z.string(),
  html_url: z.string(),
  created_at: Time,
  updated_at: Time,
  protection_rules: z
    .array(
      z.object({
        id: z.number().int(),
        type: z.literal("branch_policy"),
      }),
    )
    .describe("The deployment branch policy's rule, when it has one: Fyrden keeps no other."),
  deployment_branch_policy: DeploymentBranchPolicy.describe(
    "Which refs may deploy; null for every ref.",
  ),
});

const BranchPolicy = z.object({
  id: z.number().int(),
  name: z.string().describe("The name pattern."),
  type: z.enum(["branch", "tag"]),
});

const Secret = z.object({
  name: z.string(),
  created_at: Time,
  updated_at: Time,
  unreadable: z
    .boolean()
    .optional()
    .describe(
      "Fyrden: present (true) when the server can no longer open the secret (its master key is gone); set it again.",
    ),
});
const Variable = z.object({
  name: z.string(),
  value: z.string(),
  created_at: Time,
  updated_at: Time,
});
const PublicKey = z.object({
  key_id: z.string().describe("Which key: pass it with `encrypted_value`."),
  key: z.string().describe("The X25519 public key, base64."),
});

const read = <T extends string>(tool: T, title: string, description: string) => ({
  tool,
  title,
  description,
  readOnly: true as const,
});
const write = <T extends string>(tool: T, title: string, description: string) => ({
  tool,
  title,
  description,
  readOnly: false as const,
});

const UNENFORCED =
  "`wait_timer` (0), `prevent_self_review` (false), `reviewers` (empty or null) and `can_admins_bypass` (true) are taken only with those values, which configure nothing, and are not stored: any other answers 422 `unsupported_protection_rule`, since Fyrden enforces no required reviewers, wait timer or custom rule.";

export const listEnvironments = defineOperation({
  id: "repos.environments.list",
  method: "GET",
  path: "/repos/{owner}/{repo}/environments",
  summary: "List environments",
  description: `The repository's deployment environments, by name without case. ${ADMIN}`,
  input: z.object({ ...RepoInput, ...page(100, 30) }),
  output: z.object({ total_count: z.number().int(), environments: z.array(Environment) }),
  permission: "environments:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: read(
    "list_environments",
    "List environments",
    "List a repository's deployment environments and their deployment branch policies.",
  ),
});

export const getEnvironment = defineOperation({
  id: "repos.environments.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/environments/{environment_name}",
  summary: "Get an environment",
  description: `One deployment environment. ${MISSING} ${ADMIN}`,
  input: z.object(EnvInput),
  output: Environment,
  permission: "environments:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: read(
    "get_environment",
    "Get an environment",
    "Get a repository's deployment environment and its deployment branch policy.",
  ),
});

export const putEnvironment = defineOperation({
  id: "repos.environments.put",
  method: "PUT",
  path: "/repos/{owner}/{repo}/environments/{environment_name}",
  summary: "Create or update an environment",
  description: `Creates the environment (${MAX_REPO_ENVIRONMENTS} a repository at most; 422 \`too_many_environments\`) or sets its deployment branch policy, answering it with 200 either way, as GitHub does. \`deployment_branch_policy\` null lets every ref deploy; left out, a new environment lets every ref deploy and an existing one keeps its policy; one of its flags must be true and the other false (422 \`invalid_branch_policy\`). Leaving \`custom_branch_policies\` deletes the environment's name patterns. ${NOT_YET} ${UNENFORCED} 422 \`invalid_environment_name\`. ${ADMIN}`,
  input: z.object({
    ...EnvInput,
    wait_timer: z.number().int().min(0).max(43_200).nullable().optional(),
    prevent_self_review: z.boolean().nullable().optional(),
    reviewers: z
      .array(z.object({ type: z.enum(["User", "Team"]), id: z.union([z.number(), z.string()]) }))
      .max(6)
      .nullable()
      .optional(),
    can_admins_bypass: z.boolean().nullable().optional(),
    deployment_branch_policy: DeploymentBranchPolicy.optional(),
  }),
  output: Environment,
  permission: "environments:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "put_environment",
    "Create or update an environment",
    "Create a repository's deployment environment, or set which refs may deploy to it.",
  ),
});

export const deleteEnvironment = defineOperation({
  id: "repos.environments.delete",
  method: "DELETE",
  path: "/repos/{owner}/{repo}/environments/{environment_name}",
  summary: "Delete an environment",
  description: `Deletes the environment with its deployment branch policies, secrets and variables, at once. ${MISSING} ${ADMIN}`,
  input: z.object(EnvInput),
  output: NoContent,
  successStatus: 204,
  permission: "environments:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "delete_environment",
    "Delete an environment",
    "Delete a repository's deployment environment with its secrets, variables and branch policies.",
  ),
});

export const listBranchPolicies = defineOperation({
  id: "repos.environments.branch_policies.list",
  method: "GET",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies",
  summary: "List deployment branch policies",
  description: `The environment's branch and tag name patterns. ${NOT_CUSTOM} ${MISSING} ${ADMIN}`,
  input: z.object({ ...EnvInput, ...page(100, 30) }),
  output: z.object({ total_count: z.number().int(), branch_policies: z.array(BranchPolicy) }),
  permission: "environments:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: read(
    "list_deployment_branch_policies",
    "List deployment branch policies",
    "List the branch and tag name patterns that may deploy to an environment.",
  ),
});

const PATTERN_RULE = `GitHub's fnmatch patterns over the branch or tag name, without \`refs/heads/\` or \`refs/tags/\`: \`*\` and \`?\` do not match \`/\`, \`**\` does. At most ${MAX_DEPLOYMENT_PATTERN_LENGTH} characters, no control characters (422 \`invalid_branch_policy_name\`).`;
const PatternName = z
  .string()
  .min(1)
  .max(4 * MAX_DEPLOYMENT_PATTERN_LENGTH)
  .describe(PATTERN_RULE);

export const createBranchPolicy = defineOperation({
  id: "repos.environments.branch_policies.create",
  method: "POST",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies",
  summary: "Create a deployment branch policy",
  description: `Adds a branch or tag name pattern (${MAX_ENVIRONMENT_BRANCH_POLICIES} an environment at most; 422 \`too_many_branch_policies\`), answered with 200 as GitHub does. A pattern the environment has already for the same type answers 409 \`branch_policy_exists\` (GitHub answers 303). ${NOT_CUSTOM} ${MISSING} ${ADMIN}`,
  input: z.object({
    ...EnvInput,
    name: PatternName,
    type: z.enum(["branch", "tag"]).default("branch").describe("Default `branch`."),
  }),
  output: BranchPolicy,
  permission: "environments:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "create_deployment_branch_policy",
    "Create a deployment branch policy",
    "Let refs matching a branch or tag name pattern deploy to an environment.",
  ),
});

const PolicyId = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const getBranchPolicy = defineOperation({
  id: "repos.environments.branch_policies.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies/{branch_policy_id}",
  summary: "Get a deployment branch policy",
  description: `One branch or tag name pattern; 404 \`branch_policy_not_found\`. ${NOT_CUSTOM} ${ADMIN}`,
  input: z.object({ ...EnvInput, branch_policy_id: PolicyId }),
  output: BranchPolicy,
  permission: "environments:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: read(
    "get_deployment_branch_policy",
    "Get a deployment branch policy",
    "Get one branch or tag name pattern of an environment.",
  ),
});

export const updateBranchPolicy = defineOperation({
  id: "repos.environments.branch_policies.update",
  method: "PUT",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies/{branch_policy_id}",
  summary: "Update a deployment branch policy",
  description: `Changes a pattern (its type stays); 404 \`branch_policy_not_found\`, 409 \`branch_policy_exists\`. ${NOT_CUSTOM} ${ADMIN}`,
  input: z.object({ ...EnvInput, branch_policy_id: PolicyId, name: PatternName }),
  output: BranchPolicy,
  permission: "environments:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "update_deployment_branch_policy",
    "Update a deployment branch policy",
    "Change a branch or tag name pattern of an environment.",
  ),
});

export const deleteBranchPolicy = defineOperation({
  id: "repos.environments.branch_policies.delete",
  method: "DELETE",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies/{branch_policy_id}",
  summary: "Delete a deployment branch policy",
  description: `Deletes a pattern; 404 \`branch_policy_not_found\`. ${NOT_CUSTOM} ${ADMIN}`,
  input: z.object({ ...EnvInput, branch_policy_id: PolicyId }),
  output: NoContent,
  successStatus: 204,
  permission: "environments:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "delete_deployment_branch_policy",
    "Delete a deployment branch policy",
    "Delete a branch or tag name pattern of an environment.",
  ),
});

const SEALING = `\`encrypted_value\` is the value (UTF-8, at most ${MAX_CI_VALUE_BYTES} bytes) in a libsodium sealed box for the environment's public key that \`key_id\` names, in base64. Refused with 422: \`bad_key_id\`, \`undecryptable_value\`, \`secret_too_large\`, \`invalid_secret_name\`, \`too_many_secrets\` (${MAX_ENVIRONMENT_SECRETS} an environment); 503 \`ci_key_unavailable\`. Answers 201 when it creates the secret, 204 when it updates it.`;

export const getEnvironmentSecretPublicKey = defineOperation({
  id: "repos.environments.secrets.public_key",
  method: "GET",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/secrets/public-key",
  summary: "Get an environment public key",
  description: `The public key to seal the environment's secret values for. Each environment has its own; one deleted and made again under the same name has the same. ${MISSING} ${ADMIN} 503 \`ci_key_unavailable\` while the server's CI key is missing or misconfigured.`,
  input: z.object(EnvInput),
  output: PublicKey,
  permission: "secrets:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: read(
    "get_environment_secret_public_key",
    "Get an environment's secrets public key",
    "Get the public key to seal an environment's Actions secret values for (libsodium sealed box).",
  ),
});

export const listEnvironmentSecrets = defineOperation({
  id: "repos.environments.secrets.list",
  method: "GET",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/secrets",
  summary: "List environment secrets",
  description: `The environment's secrets by name: names and times, never values. ${MISSING} ${ADMIN}`,
  input: z.object({ ...EnvInput, ...page(100, 30) }),
  output: z.object({ total_count: z.number().int(), secrets: z.array(Secret) }),
  permission: "secrets:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: read(
    "list_environment_secrets",
    "List environment secrets",
    "List an environment's Actions secrets (names only, never values).",
  ),
});

export const getEnvironmentSecret = defineOperation({
  id: "repos.environments.secrets.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/secrets/{secret_name}",
  summary: "Get an environment secret",
  description: `One secret's name and times, never its value. ${MISSING} ${ADMIN}`,
  input: z.object({ ...EnvInput, secret_name: SecretName }),
  output: Secret,
  permission: "secrets:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: read(
    "get_environment_secret",
    "Get an environment secret",
    "Get an Actions secret of an environment (name and times, never the value).",
  ),
});

export const setEnvironmentSecret = defineOperation({
  id: "repos.environments.secrets.set",
  method: "PUT",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/secrets/{secret_name}",
  summary: "Create or update an environment secret",
  description: `Sets a secret of the environment. ${SEALING}${FENCE} ${MISSING} ${ADMIN}`,
  input: z.object({
    ...EnvInput,
    secret_name: SecretName,
    encrypted_value: z.string().max(262_144),
    key_id: z.string().max(100),
  }),
  output: NoContent,
  successStatuses: [201, 204],
  permission: "secrets:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "set_environment_secret",
    "Set an environment secret",
    "Create or update an environment's Actions secret. The value must be sealed (libsodium sealed box, base64) for the environment's public key, never sent as plain text.",
  ),
});

export const deleteEnvironmentSecret = defineOperation({
  id: "repos.environments.secrets.delete",
  method: "DELETE",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/secrets/{secret_name}",
  summary: "Delete an environment secret",
  description: `Deletes a secret of the environment. ${MISSING} ${ADMIN}`,
  input: z.object({ ...EnvInput, secret_name: SecretName }),
  output: NoContent,
  successStatus: 204,
  permission: "secrets:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "delete_environment_secret",
    "Delete an environment secret",
    "Delete an environment's Actions secret.",
  ),
});

export const listEnvironmentVariables = defineOperation({
  id: "repos.environments.variables.list",
  method: "GET",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/variables",
  summary: "List environment variables",
  description: `The environment's variables by name, with their values. ${MISSING} ${ADMIN}`,
  input: z.object({ ...EnvInput, ...page(30, 10) }),
  output: z.object({ total_count: z.number().int(), variables: z.array(Variable) }),
  permission: "variables:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: read(
    "list_environment_variables",
    "List environment variables",
    "List an environment's Actions variables.",
  ),
});

const VARIABLE_LIMITS = `${MAX_ENVIRONMENT_VARIABLES} an environment at most (422 \`too_many_variables\`), holding ${MAX_ENVIRONMENT_VARIABLES_BYTES / 1024} KiB of names and values together (422 \`environment_variables_too_large\`, Fyrden's limit)`;

export const createEnvironmentVariable = defineOperation({
  id: "repos.environments.variables.create",
  method: "POST",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/variables",
  summary: "Create an environment variable",
  description: `Creates a variable of the environment (${VARIABLE_LIMITS}); 409 \`variable_exists\` when it has one of the name, 422 \`invalid_variable_name\`.${FENCE} ${MISSING} ${ADMIN}`,
  input: z.object({ ...EnvInput, name: VariableName, value: VariableValue }),
  output: NoContent,
  successStatus: 201,
  permission: "variables:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "create_environment_variable",
    "Create an environment variable",
    "Create an environment's Actions variable.",
  ),
});

export const getEnvironmentVariable = defineOperation({
  id: "repos.environments.variables.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/variables/{name}",
  summary: "Get an environment variable",
  description: `One variable, with its value. ${MISSING} ${ADMIN}`,
  input: z.object({ ...EnvInput, name: VariableName }),
  output: Variable,
  permission: "variables:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: read(
    "get_environment_variable",
    "Get an environment variable",
    "Get an environment's Actions variable.",
  ),
});

export const updateEnvironmentVariable = defineOperation({
  id: "repos.environments.variables.update",
  method: "PATCH",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/variables/{name}",
  summary: "Update an environment variable",
  description: `Changes a variable's value, within the environment's ${MAX_ENVIRONMENT_VARIABLES_BYTES / 1024} KiB. A variable is not renamed: a body \`name\` other than the path's (ignoring case) answers 422 \`invalid_input\`, where GitHub renames.${FENCE} ${MISSING} ${ADMIN}`,
  input: z.object({ ...EnvInput, name: VariableName, value: VariableValue.optional() }),
  output: NoContent,
  successStatus: 204,
  permission: "variables:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "update_environment_variable",
    "Update an environment variable",
    "Change an environment's Actions variable.",
  ),
});

export const deleteEnvironmentVariable = defineOperation({
  id: "repos.environments.variables.delete",
  method: "DELETE",
  path: "/repos/{owner}/{repo}/environments/{environment_name}/variables/{name}",
  summary: "Delete an environment variable",
  description: `Deletes a variable of the environment. ${MISSING} ${ADMIN}`,
  input: z.object({ ...EnvInput, name: VariableName }),
  output: NoContent,
  successStatus: 204,
  permission: "variables:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: write(
    "delete_environment_variable",
    "Delete an environment variable",
    "Delete an environment's Actions variable.",
  ),
});
