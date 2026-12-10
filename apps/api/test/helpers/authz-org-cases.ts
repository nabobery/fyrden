export type Outcome = { status: number; code?: string };

/**
 * For each organization operation: an input beyond the path, and what the
 * organization's only owner gets once authorization has passed, in an
 * organization of its own with no secret, variable, team, runner,
 * repository named `checked` or export. A new operation needs an entry.
 */
export const ORG_CASES: Record<string, { input: Record<string, unknown>; expected: Outcome }> = {
  "orgs.update": { input: { require_dpop: false }, expected: { status: 200 } },
  "orgs.default_labels.get": { input: {}, expected: { status: 200 } },
  "orgs.default_labels.set": { input: { labels: [] }, expected: { status: 200 } },
  "orgs.members.list": { input: {}, expected: { status: 200 } },
  // {username} is the owner, the organization's last owner, for the stranger too.
  "orgs.memberships.set": { input: {}, expected: { status: 409, code: "last_owner" } },
  "orgs.memberships.remove": { input: {}, expected: { status: 409, code: "last_owner" } },
  "quotas.org.get": { input: {}, expected: { status: 200 } },
  "costs.org.get": {
    input: { month: "2099-01" },
    expected: { status: 422, code: "month_in_future" },
  },
  "orgs.repos.create": { input: { name: "checked" }, expected: { status: 201 } },
  "orgs.teams.list": { input: {}, expected: { status: 200 } },
  "orgs.teams.create": { input: { name: "checked" }, expected: { status: 201 } },
  "orgs.teams.memberships.set": { input: {}, expected: { status: 404, code: "team_not_found" } },
  "orgs.teams.memberships.remove": {
    input: {},
    expected: { status: 404, code: "team_not_found" },
  },
  "orgs.teams.repos.set": { input: {}, expected: { status: 404, code: "repo_not_found" } },
  "orgs.teams.repos.remove": { input: {}, expected: { status: 404, code: "repo_not_found" } },
  "orgs.actions.secrets.public_key": { input: {}, expected: { status: 200 } },
  "orgs.actions.secrets.list": { input: {}, expected: { status: 200 } },
  "orgs.actions.secrets.get": { input: {}, expected: { status: 404, code: "secret_not_found" } },
  // A sealed value is checked after authorization: a key id that is none.
  "orgs.actions.secrets.set": {
    input: { encrypted_value: "", key_id: "checked", visibility: "all" },
    expected: { status: 422, code: "bad_key_id" },
  },
  "orgs.actions.secrets.delete": {
    input: {},
    expected: { status: 404, code: "secret_not_found" },
  },
  "orgs.actions.secrets.repos.list": {
    input: {},
    expected: { status: 404, code: "secret_not_found" },
  },
  "orgs.actions.secrets.repos.set": {
    input: { selected_repository_ids: [] },
    expected: { status: 404, code: "secret_not_found" },
  },
  "orgs.actions.secrets.repos.add": {
    input: {},
    expected: { status: 404, code: "secret_not_found" },
  },
  "orgs.actions.secrets.repos.remove": {
    input: {},
    expected: { status: 404, code: "secret_not_found" },
  },
  "orgs.actions.variables.list": { input: {}, expected: { status: 200 } },
  "orgs.actions.variables.create": {
    input: { name: "CHECKED", value: "checked", visibility: "all" },
    expected: { status: 201 },
  },
  "orgs.actions.variables.get": {
    input: {},
    expected: { status: 404, code: "variable_not_found" },
  },
  "orgs.actions.variables.update": {
    input: { value: "checked" },
    expected: { status: 404, code: "variable_not_found" },
  },
  "orgs.actions.variables.delete": {
    input: {},
    expected: { status: 404, code: "variable_not_found" },
  },
  "orgs.actions.variables.repos.list": {
    input: {},
    expected: { status: 404, code: "variable_not_found" },
  },
  "orgs.actions.variables.repos.set": {
    input: { selected_repository_ids: [] },
    expected: { status: 404, code: "variable_not_found" },
  },
  "orgs.actions.variables.repos.add": {
    input: {},
    expected: { status: 404, code: "variable_not_found" },
  },
  "orgs.actions.variables.repos.remove": {
    input: {},
    expected: { status: 404, code: "variable_not_found" },
  },
  "orgs.actions.retention.get": { input: {}, expected: { status: 200 } },
  "orgs.actions.retention.set": { input: { days: 30 }, expected: { status: 204 } },
  "orgs.actions.retention.delete": { input: {}, expected: { status: 204 } },
  "orgs.exports.create": { input: {}, expected: { status: 202 } },
  // {export_id} names no export of the organization.
  "orgs.exports.get": { input: {}, expected: { status: 404, code: "export_not_found" } },
  // Runners are off in this file: registering one is refused after authorization.
  "orgs.runners.registration_tokens.create": {
    input: {},
    expected: { status: 409, code: "runners_off" },
  },
  "orgs.runners.registration_tokens.cancel": { input: {}, expected: { status: 200 } },
  "orgs.runners.list": { input: {}, expected: { status: 200 } },
  "orgs.runners.get": { input: {}, expected: { status: 404, code: "runner_not_found" } },
  "orgs.runners.access.update": {
    input: { allows_public: false },
    expected: { status: 404, code: "runner_not_found" },
  },
  "orgs.runners.repositories.add": {
    input: {},
    expected: { status: 404, code: "runner_not_found" },
  },
  "orgs.runners.repositories.remove": {
    input: {},
    expected: { status: 404, code: "runner_not_found" },
  },
  "orgs.runners.delete": { input: {}, expected: { status: 404, code: "runner_not_found" } },
};
