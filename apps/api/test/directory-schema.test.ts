import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const now = 1_760_000_000_000;

async function insertPrincipal(
  id: string,
  type: string,
  handle: string | null,
  ownerId: string | null = null,
) {
  await env.DIRECTORY.prepare(
    "INSERT INTO principals (id, type, handle, owner_id, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(id, type, handle, ownerId, now)
    .run();
}

describe("D1 directory schema", () => {
  it("has the identity, token, repo directory and audit tables", async () => {
    const { results } = await env.DIRECTORY.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name",
    ).all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual([
      "audit_log",
      "audit_segments",
      "ci_action_bindings",
      "ci_artifact_days",
      "ci_artifact_storage",
      "ci_artifact_storage_total",
      "ci_budget_days",
      "ci_budget_receipts",
      "ci_dispatch",
      "ci_job_tokens",
      "ci_log_read_days",
      "ci_pending_jobs",
      "ci_runner_registrations",
      "ci_runner_repos",
      "ci_runners",
      "ci_tasks",
      "ci_waiting_runs",
      "deployment_settings",
      "dpop_proofs",
      "email_admissions",
      "email_attempts",
      "email_confirmations",
      "email_counters",
      "email_deliveries",
      "email_mailboxes",
      "email_preferences",
      "email_spend",
      "email_suppressions",
      "email_unsubscribes",
      "export_cutoffs",
      "grants",
      "handle_reservations",
      "idempotency_keys",
      "live_admissions",
      "live_budget_days",
      "live_budget_receipts",
      "live_budget_state",
      "live_duration_owners",
      "live_recovery_targets",
      "live_socket_deps",
      "live_sockets",
      "live_ticket_days",
      "live_ticket_transports",
      "memberships",
      "oauth_clients",
      "oauth_requests",
      "passkeys",
      "principal_lifecycle",
      "principals",
      "read_model_barriers",
      "read_model_preservation_pages",
      "read_model_recoveries",
      "read_model_writers",
      "refresh_tokens",
      "repo_deletion_cleanups",
      "repo_deletions",
      "repo_redirects",
      "repo_settings_writes",
      "repo_transfers",
      "repos",
      "revocation_targets",
      "revocations",
      "sessions",
      "source_epochs",
      "ssh_signing_keys",
      "stars",
      "thread_preferences",
      "tokens",
      "user_deletions",
      "user_emails",
      "user_retirements",
      "watch_preferences",
      "webauthn_challenges",
    ]);
  });

  it("records the token a token was minted from, none for the tokens before", async () => {
    const { results } = await env.DIRECTORY.prepare(
      "SELECT name, \"notnull\" AS required FROM pragma_table_info('tokens') WHERE name = 'source_id'",
    ).all<{ name: string; required: number }>();
    expect(results).toEqual([{ name: "source_id", required: 0 }]);
  });

  it("leaves repositories without an export marker until an export begins", async () => {
    const { results } = await env.DIRECTORY.prepare(
      `SELECT name, "notnull" AS required, dflt_value FROM pragma_table_info('repos')
       WHERE name IN ('export_id', 'export_token', 'export_fenced_until') ORDER BY name`,
    ).all<{ name: string; required: number; dflt_value: string | null }>();
    expect(results).toEqual([
      { name: "export_fenced_until", required: 0, dflt_value: null },
      { name: "export_id", required: 0, dflt_value: null },
      { name: "export_token", required: 0, dflt_value: null },
    ]);
  });

  it("keeps handles unique regardless of case", async () => {
    await insertPrincipal("usr_A1", "user", "Alice");
    await expect(insertPrincipal("org_A2", "org", "alice")).rejects.toThrow(/UNIQUE/);
  });

  it("requires an owner for agents and forbids one for users", async () => {
    await insertPrincipal("usr_B1", "user", "bob");
    await expect(insertPrincipal("agt_B2", "agent", "bob-bot")).rejects.toThrow(/CHECK/);
    await insertPrincipal("agt_B3", "agent", "bob-bot", "usr_B1");
    await expect(insertPrincipal("usr_B4", "user", "carol", "usr_B1")).rejects.toThrow(/CHECK/);
  });

  it("frees a repo name once the old repo is a deleted tombstone", async () => {
    await insertPrincipal("org_C1", "org", "acme");
    const insertRepo = (id: string, state: string) =>
      env.DIRECTORY.prepare(
        "INSERT INTO repos (id, owner_id, name, network_id, org_shard, visibility, state, created_at, updated_at) VALUES (?, 'org_C1', 'Widgets', ?, 'org_C1', 'private', ?, ?, ?)",
      )
        .bind(id, `net_${id}`, state, now, now)
        .run();
    await insertRepo("rep_C1", "active");
    await expect(insertRepo("rep_C2", "active")).rejects.toThrow(/UNIQUE/);
    await env.DIRECTORY.prepare("UPDATE repos SET state = 'deleted' WHERE id = 'rep_C1'").run();
    await insertRepo("rep_C3", "active");
  });

  it("stores only 64-character token hashes", async () => {
    await insertPrincipal("usr_D1", "user", "dave");
    const insertToken = (hash: string) =>
      env.DIRECTORY.prepare(
        "INSERT INTO tokens (id, token_hash, type, principal_id, expires_at, created_at) VALUES (?, ?, 'pat', 'usr_D1', ?, ?)",
      )
        .bind(`tok_${hash.slice(0, 8)}`, hash, now + 1, now)
        .run();
    await expect(insertToken("fyrden_pat_plaintext")).rejects.toThrow(/CHECK/);
    await insertToken("a".repeat(64));
  });
});
