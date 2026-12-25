// The session terminal-mcp.gif records: an agent on a token delegated to it by ada lists the
// tools its grant leaves it, opens a pull request, comments on it and reads its merge status.
// `pnpm demo:assets` runs it under VHS against the seeded stack, which it names in the
// environment: FYRDEN_URL, AGENT_TOKEN, GRANT_ID, ALL_TOOLS (what ada's own token lists), HEAD,
// and DONE, the file it names its pull request in once every call has answered.
import { writeFile } from "node:fs/promises";
import { agentSession, listToolNames } from "./agent.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const origin = env("FYRDEN_URL");
const owner = "ada";
const repo = "atlas";
const pace = (ms: number) => new Promise((done) => setTimeout(done, ms));
const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[22m`;
const pink = (s: string) => `\x1b[38;2;255;114;159m${s}\x1b[39m`;
const green = (s: string) => `\x1b[32m${s}\x1b[39m`;

async function step(tool: string, detail: string) {
  console.log(`\n${pink("→")} ${bold(tool)}  ${dim(detail)}`);
  await pace(500);
}
const answer = async (text: string, ms = 900) => {
  console.log(`  ${green("←")} ${text}`);
  await pace(ms);
};

const agent = await agentSession(origin, env("AGENT_TOKEN"), env("GRANT_ID"));
console.log(dim(`atlas-bot, acting for ${owner} through grant ${env("GRANT_ID").slice(0, 8)}…`));
console.log(dim(`token scope: ${agent.scope}, bound to the agent's DPoP key`));
await pace(1_200);

await step("tools/list", "");
const names = await listToolNames(agent.client);
await answer(`${names.length} of ${env("ALL_TOOLS")} tools: only what the grant allows`, 400);
for (const name of ["create_pull_request", "add_issue_comment", "get_pull_request_status"])
  console.log(`    ${names.includes(name) ? green("✓") : "✗"} ${name}`);
for (const name of ["commit_files", "merge_pull_request", "create_grant"])
  console.log(`    ${names.includes(name) ? green("✓") : dim("✗")} ${dim(name)}`);
await pace(1_600);

const head = env("HEAD");
await step("create_pull_request", `${head} → main`);
const pull = await agent.call<{ number: number; title: string; html_url?: string }>(
  "create_pull_request",
  {
    owner,
    repo,
    head,
    base: "main",
    title: "Document the disk cache's path",
    body: "Says where the disk cache writes: `cache.path`, in docs/guide.md.",
  },
);
await answer(`#${pull.number} ${pull.title}`);

await step("add_issue_comment", `#${pull.number}`);
await agent.call("add_issue_comment", {
  owner,
  repo,
  issue_number: pull.number,
  body: "The guide's Caching section now names `cache.path`.",
});
await answer("commented");

await step("get_pull_request_status", `#${pull.number}`);
const status = await agent.call<{
  mergeability: { status: string };
  conflicts: { status: string };
  reviews: { status: string; approvals: number; required_approvals: number };
}>("get_pull_request_status", { owner, repo, pull_number: pull.number });
await answer(
  `mergeable: ${status.mergeability.status}, conflicts: ${status.conflicts.status}, reviews: ${status.reviews.status} (${status.reviews.approvals} of ${status.reviews.required_approvals} required)`,
  1_500,
);
await agent.close();
await writeFile(env("DONE"), JSON.stringify({ pull: pull.number }));
