import type { CorpusCase } from "../types.js";

// biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression, as plain text
const REGISTRY_USER = "${{ vars.REGISTRY_USER }}";
// biome-ignore lint/suspicious/noTemplateCurlyInString: a workflow expression, as plain text
const REGISTRY_PASSWORD = "${{ secrets.REGISTRY_PASSWORD }}";
const TOKEN_SCOPES =
  "What a widened job token may do is not built yet; the parser models the scopes.";
const LABELS =
  "Label matching is the scheduler's, before any runner; the parser models the list form.";
const REGISTRY =
  "Passed to the runner as written; showing it needs a private registry, published ports or host mounts on the test machine.";

export default {
  id: "job-fields",
  proves: [
    { feature: "permissions", value: "actions", level: "parse", why: TOKEN_SCOPES },
    { feature: "permissions", value: "checks", level: "parse", why: TOKEN_SCOPES },
    { feature: "permissions", value: "contents", level: "parse", why: TOKEN_SCOPES },
    { feature: "permissions", value: "issues", level: "parse", why: TOKEN_SCOPES },
    { feature: "permissions", value: "pull-requests", level: "parse", why: TOKEN_SCOPES },
    { feature: "permissions", value: "statuses", level: "parse", why: TOKEN_SCOPES },
    { feature: "jobs.<job_id>.permissions", level: "parse", why: TOKEN_SCOPES },
    { feature: "jobs.<job_id>.runs-on.labels", level: "parse", why: LABELS },
    { feature: "jobs.<job_id>.container.credentials", level: "parse", why: REGISTRY },
    { feature: "jobs.<job_id>.container.credentials.username", level: "parse", why: REGISTRY },
    { feature: "jobs.<job_id>.container.credentials.password", level: "parse", why: REGISTRY },
    { feature: "jobs.<job_id>.container.ports", level: "parse", why: REGISTRY },
    { feature: "jobs.<job_id>.container.volumes", level: "parse", why: REGISTRY },
    { feature: "jobs.<job_id>.services.<service_id>.credentials", level: "parse", why: REGISTRY },
    {
      feature: "jobs.<job_id>.services.<service_id>.credentials.username",
      level: "parse",
      why: REGISTRY,
    },
    {
      feature: "jobs.<job_id>.services.<service_id>.credentials.password",
      level: "parse",
      why: REGISTRY,
    },
    { feature: "jobs.<job_id>.services.<service_id>.ports", level: "parse", why: REGISTRY },
    { feature: "jobs.<job_id>.services.<service_id>.volumes", level: "parse", why: REGISTRY },
    { feature: "jobs.<job_id>.services.<service_id>.options", level: "parse", why: REGISTRY },
  ],
  tiers: ["parse"],
  trigger: "push",
  expect: {
    parse: "ok",
    model: {
      permissions: {
        kind: "scopes",
        scopes: [
          { scope: "actions", access: "read" },
          { scope: "checks", access: "write" },
          { scope: "contents", access: "read" },
          { scope: "issues", access: "write" },
          { scope: "pull-requests", access: "write" },
          { scope: "statuses", access: "write" },
        ],
      },
      jobs: [
        {
          runsOn: { kind: "literal", value: [{ value: "ubuntu-latest" }] },
          permissions: { kind: "scopes", scopes: [{ scope: "contents", access: "read" }] },
          container: {
            credentials: {
              username: { value: REGISTRY_USER },
              password: { value: REGISTRY_PASSWORD },
            },
            ports: [{ value: "8080" }],
            volumes: [{ value: "/tmp/corpus:/corpus" }],
          },
          services: [
            {
              id: { value: "store" },
              credentials: {
                username: { value: REGISTRY_USER },
                password: { value: REGISTRY_PASSWORD },
              },
              ports: [{ value: "6379:6379" }],
              volumes: [{ value: "/tmp/store:/data" }],
              options: { value: '--health-cmd "redis-cli ping"' },
            },
          ],
        },
      ],
    },
    plan: { jobs: ["fields"] },
  },
} as const satisfies CorpusCase;
