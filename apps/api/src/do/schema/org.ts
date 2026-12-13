import type { DoMigration } from "@fyrden/adapters-cloudflare/migrations";

/**
 * OrgDO schema: one account (an organization, or a user's own namespace)
 * and the access to its repositories. Released migrations never change;
 * add a new version instead.
 *
 * - `org_meta`: the account, its restore generation (`epoch_gen`, from the
 *   directory's `source_epochs`) and `acl_version`, bumped by every change
 *   of access in the change's transaction.
 * - `members`: an organization's members, their roles and handles (for
 *   listing in handle order).
 * - `collaborators` (v2): principals with a role on one repository.
 * - `teams`, `team_members`, `team_repos` (v2): an organization's teams,
 *   their members (members of the organization) and their roles on its
 *   repositories.
 * - `forgotten_repos` (v2): deleted repositories, so a grant that arrives
 *   after their records were removed is refused.
 * - `quota_limits`, `quota_usage`, `quota_holds`, `quota_confirmed` (v3):
 *   the account's quotas, the storage its repositories' committed uploads
 *   use, and what uploads not committed yet hold.
 * - `transfer_ops`, `released_repos` (v4): the transfer steps this account
 *   did (each once, with what a release handed over), and repositories
 *   that left it for another account, so a late grant, storage charge or
 *   confirmation is not taken here.
 * - `quota_assets` (v10): each repository's own statement of the bytes its
 *   release assets hold, with the tuple (`epoch_gen`, `seq`) that orders
 *   its statements; counted in the account's usage.
 * - `ci_minutes` (v12): CI minutes reserved and used by reservation key, in
 *   the UTC month of the grant; released keys stay, so a late reserve of
 *   one grants nothing.
 * - `default_labels` (v7): an organization's default labels, copied into
 *   its new repositories; GitHub's set until `org_meta.default_labels_set`.
 * - `ci_data_keys`, `ci_secrets`, `ci_secret_repos`, `ci_variables`,
 *   `ci_variable_repos`, `ci_repo_epochs` (v11): Actions secrets and
 *   variables. Each data key generation is stored wrapped under the CI
 *   master key named by `master_key_id`; a secret is ciphertext under its
 *   generation's data key, never plain text. `scope` is `org` or a
 *   repository id; the `_repos` tables list the repositories an
 *   organization entry with visibility `selected` reaches. A repository's
 *   CI epoch changes when it leaves, arrives or is deleted, so a write
 *   prepared before then is refused at its commit.
 * - `ci_environments`, `ci_environment_generations`, `ci_environment_refs`
 *   (v14): a repository's deployment environments, keyed by their name
 *   without case, and the branch and tag name patterns of those whose
 *   policy is `custom`. An environment's secrets and variables are in
 *   `ci_secrets` and `ci_variables` under scope `env:<repo_id>:<name_key>`.
 *   Its `generation`, drawn from the account's counter and never reused,
 *   changes when it is deleted and made again, so a write prepared, or a
 *   job admitted, against the one it read is refused at its commit.
 * - `jobs` (v16): the account's background work, the table the repository
 *   objects' job queue runs.
 * - `exports`, `export_repos`, `export_chunks`, `export_assets`,
 *   `export_actors`, `export_objects` (v16): organization exports, each
 *   repository's progress and outcome in one, the archive's JSON Lines
 *   staged until written, the release assets to copy with their digests,
 *   the actors each repository's lines name, and the archive objects
 *   written so far, each with the token its last put was recorded under
 *   and that put's length, SHA-256 and MD5, and (v17) the R2 etag the put
 *   answered, which a download reads the object on the condition of; a row
 *   written before v17 has none, and its file is not downloaded. In v17
 *   each export also counts its repositories and their outcomes for status.
 * - `pending_audit`: audit rows of access changes, written in the change's
 *   transaction and delivered to the directory's `audit_log` (then
 *   deleted); the alarm retries what could not be delivered.
 */
export const orgSchema: readonly DoMigration[] = [
  {
    version: 1,
    name: "org_core",
    sql: `
      CREATE TABLE org_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('org', 'user')),
        epoch_gen INTEGER NOT NULL,
        epoch_uuid TEXT NOT NULL,
        acl_version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE members (
        principal_id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
        added_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX members_owners ON members (principal_id) WHERE role = 'owner';
      CREATE INDEX members_handle ON members (handle COLLATE NOCASE);

      CREATE TABLE pending_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        actor_id TEXT,
        action TEXT NOT NULL,
        target_id TEXT NOT NULL,
        details TEXT NOT NULL CHECK (json_valid(details)),
        request_id TEXT
      ) STRICT;
    `,
  },
  {
    version: 2,
    // Collaborators (any account's repository) and teams (organizations):
    // flat teams, their members, and the role each team has on repositories.
    name: "org_grants",
    sql: `
      CREATE TABLE collaborators (
        repo_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        handle TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
        added_at INTEGER NOT NULL,
        PRIMARY KEY (repo_id, principal_id)
      ) STRICT;
      CREATE INDEX collaborators_handle ON collaborators (repo_id, handle COLLATE NOCASE);

      CREATE TABLE teams (
        team_id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE team_members (
        team_id TEXT NOT NULL REFERENCES teams (team_id),
        principal_id TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (team_id, principal_id)
      ) STRICT;
      CREATE INDEX team_members_principal ON team_members (principal_id);

      CREATE TABLE team_repos (
        team_id TEXT NOT NULL REFERENCES teams (team_id),
        repo_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
        added_at INTEGER NOT NULL,
        PRIMARY KEY (team_id, repo_id)
      ) STRICT;
      CREATE INDEX team_repos_repo ON team_repos (repo_id);

      -- Deleted repositories: no grant names them again.
      CREATE TABLE forgotten_repos (
        repo_id TEXT PRIMARY KEY,
        forgotten_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 3,
    name: "quotas",
    // Limits (null: the instance default); bytes each repository's
    // committed uploads stored; holds of uploads not committed yet (a
    // reservation while one is stored, a charge from its commit until it
    // is confirmed), which lapse at `expires_at`; uploads confirmed, so a
    // confirmation counts once.
    sql: `
      CREATE TABLE quota_limits (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        max_repos INTEGER CHECK (max_repos >= 0),
        max_storage_bytes INTEGER CHECK (max_storage_bytes >= 0),
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE quota_usage (
        repo_id TEXT PRIMARY KEY,
        bytes INTEGER NOT NULL CHECK (bytes >= 0)
      ) STRICT;

      CREATE TABLE quota_holds (
        upload_id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('reserved', 'charged')),
        bytes INTEGER NOT NULL CHECK (bytes >= 0),
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX quota_holds_expiry ON quota_holds (expires_at);
      CREATE INDEX quota_holds_repo ON quota_holds (repo_id);

      CREATE TABLE quota_confirmed (
        upload_id TEXT PRIMARY KEY,
        confirmed_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX quota_confirmed_at ON quota_confirmed (confirmed_at);
    `,
  },
  {
    version: 4,
    name: "transfers",
    sql: `
      CREATE TABLE transfer_ops (
        transfer_id TEXT NOT NULL,
        op TEXT NOT NULL CHECK (op IN ('adopt', 'release')),
        -- What a release handed over (collaborators, storage usage), answered again on a retry.
        handed_over TEXT CHECK (handed_over IS NULL OR json_valid(handed_over)),
        done_at INTEGER NOT NULL,
        PRIMARY KEY (transfer_id, op)
      ) STRICT;

      CREATE TABLE released_repos (
        repo_id TEXT PRIMARY KEY,
        transfer_id TEXT NOT NULL,
        released_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 5,
    // A repository on its way in (a transfer between its admission and its
    // adoption): its collaborators, counted against the members a change
    // would leave; its storage is held in quota_holds under the transfer's
    // id, until the transfer ends. Once adopted or called off (`done`), the
    // row stays a while (`expires_at`) so a late runner makes no room again.
    name: "transfer_arrivals",
    sql: `
      CREATE TABLE transfer_arrivals (
        transfer_id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('held', 'done')),
        -- The uploads it owes confirmations of, each charged here under its own id.
        owed TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(owed)),
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE transfer_arrival_collaborators (
        transfer_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        PRIMARY KEY (transfer_id, principal_id)
      ) STRICT;
    `,
  },
  {
    version: 6,
    // Events of the account, sent as a repository's are (an outbox, drained
    // by the alarm): for now, that principals no longer read repositories,
    // so their activity feeds forget what they held of them.
    name: "outbox",
    sql: `
      ALTER TABLE org_meta ADD COLUMN source_seq INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE outbox (
        source_seq INTEGER PRIMARY KEY,
        event TEXT NOT NULL CHECK (json_valid(event)),
        bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE outbox_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_drain_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      ) STRICT;
      CREATE TABLE event_payloads (
        event_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL CHECK (json_valid(payload)),
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      ) STRICT;
      CREATE INDEX event_payloads_sent ON event_payloads (sent_at) WHERE sent_at IS NOT NULL;
    `,
  },
  {
    version: 7,
    // An organization's default labels, in the order set; GitHub's until it
    // sets its own (a user's repositories always get GitHub's).
    name: "default_labels",
    sql: `
      ALTER TABLE org_meta ADD COLUMN default_labels_set INTEGER NOT NULL DEFAULT 0
        CHECK (default_labels_set IN (0, 1));
      CREATE TABLE default_labels (
        position INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL CHECK (length(color) = 6),
        description TEXT
      ) STRICT;
      CREATE UNIQUE INDEX default_labels_name ON default_labels (name COLLATE NOCASE);
    `,
  },
  {
    version: 8,
    // A principal's collaborator grants, for a user deletion's retirement
    // (members and team members are keyed by principal already).
    name: "collaborators_principal",
    sql: `
      CREATE INDEX collaborators_principal ON collaborators (principal_id);
    `,
  },
  {
    version: 9,
    // A restored object's reconciliation: where it got to forgetting the
    // principals deleted since its backup (null: none under way), and the
    // page whose rows it is removing (JSON; null between pages).
    name: "reconcile_cursor",
    sql: `
      ALTER TABLE org_meta ADD COLUMN reconcile_cursor TEXT;
      ALTER TABLE org_meta ADD COLUMN reconcile_pending TEXT;
    `,
  },
  {
    version: 10,
    // A repository's release assets, stated as a total (the newest tuple
    // wins); and, for an arriving repository, the total it brings (JSON;
    // null until a transfer stores one).
    name: "quota_assets",
    sql: `
      CREATE TABLE quota_assets (
        repo_id TEXT PRIMARY KEY,
        bytes INTEGER NOT NULL CHECK (bytes >= 0),
        epoch_gen INTEGER NOT NULL,
        seq INTEGER NOT NULL
      ) STRICT;
      ALTER TABLE transfer_arrivals ADD COLUMN assets TEXT
        CHECK (assets IS NULL OR json_valid(assets));
    `,
  },
  {
    version: 11,
    // Actions secrets and variables, and the data keys secrets are sealed
    // with (`lost_at`: when a newer generation replaced one whose master key
    // was gone).
    name: "ci_secrets",
    sql: `
      CREATE TABLE ci_data_keys (
        generation INTEGER PRIMARY KEY CHECK (generation >= 1),
        wrapped TEXT NOT NULL,
        nonce TEXT NOT NULL,
        master_key_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        lost_at INTEGER
      ) STRICT;
      CREATE TABLE ci_secrets (
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        generation INTEGER NOT NULL REFERENCES ci_data_keys (generation),
        nonce TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        visibility TEXT CHECK (visibility IN ('all', 'private', 'selected')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, name),
        CHECK ((scope = 'org') = (visibility IS NOT NULL))
      ) STRICT;
      CREATE TABLE ci_secret_repos (
        name TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        PRIMARY KEY (name, repo_id)
      ) STRICT;
      CREATE INDEX ci_secret_repos_repo ON ci_secret_repos (repo_id);
      CREATE TABLE ci_variables (
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        visibility TEXT CHECK (visibility IN ('all', 'private', 'selected')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, name),
        CHECK ((scope = 'org') = (visibility IS NOT NULL))
      ) STRICT;
      CREATE TABLE ci_variable_repos (
        name TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        PRIMARY KEY (name, repo_id)
      ) STRICT;
      CREATE INDEX ci_variable_repos_repo ON ci_variable_repos (repo_id);
      CREATE TABLE ci_repo_epochs (
        repo_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 12,
    name: "ci_minutes",
    sql: `
      CREATE TABLE ci_minutes (
        key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 200),
        agent_id TEXT,
        month TEXT NOT NULL CHECK (length(month) = 7),
        reserved INTEGER NOT NULL CHECK (reserved >= 0),
        used INTEGER NOT NULL DEFAULT 0 CHECK (used BETWEEN 0 AND reserved),
        state TEXT NOT NULL CHECK (state IN ('held', 'settled', 'released')),
        settle_by INTEGER CHECK (settle_by IS NOT NULL OR state = 'released'),
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX ci_minutes_month ON ci_minutes (month, agent_id);
    `,
  },
  {
    version: 13,
    // A data key generation retired by a replacement (src/do/org/ci-secrets.ts
    // `replaceDataKey`): its wrapped key erased, and the generation that retired it.
    name: "ci_data_key_replacement",
    sql: `
      ALTER TABLE ci_data_keys ADD COLUMN replaced_at INTEGER;
      ALTER TABLE ci_data_keys ADD COLUMN replaced_by INTEGER;
    `,
  },
  {
    version: 14,
    name: "ci_environments",
    sql: `
      CREATE TABLE ci_environments (
        repo_id TEXT NOT NULL,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL,
        generation INTEGER NOT NULL UNIQUE CHECK (generation >= 1),
        branch_policy TEXT NOT NULL CHECK (branch_policy IN ('all', 'protected', 'custom')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (repo_id, name_key)
      ) STRICT;
      CREATE TABLE ci_environment_generations (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE ci_environment_refs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_id TEXT NOT NULL,
        name_key TEXT NOT NULL,
        pattern TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('branch', 'tag')),
        UNIQUE (repo_id, name_key, kind, pattern)
      ) STRICT;
    `,
  },
  {
    version: 15,
    // How long CI runs are kept (src/do/org/ci-retention.ts): the organization's
    // value (scope 'org') and each repository's (scope: its id).
    name: "ci_retention",
    sql: `
      CREATE TABLE ci_retention (
        scope TEXT PRIMARY KEY,
        days INTEGER NOT NULL CHECK (days BETWEEN 7 AND 400),
        updated_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 16,
    // The account's background work, run by the job queue the repository
    // objects use, and its organization exports (src/do/org/export-job.ts).
    name: "org_exports",
    sql: `
      CREATE TABLE jobs (
        job_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
        cursor BLOB,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_run_at INTEGER NOT NULL,
        lease_expires_at INTEGER,
        claim INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX jobs_due ON jobs (state, next_run_at);
      CREATE TABLE exports (
        export_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('running', 'published', 'failed')),
        phase TEXT NOT NULL,
        deployment_id TEXT NOT NULL,
        requested_by TEXT,
        list_after TEXT,
        cutoff_at INTEGER,
        verified_after TEXT,
        sweep_cursor TEXT,
        sweep_restarts INTEGER NOT NULL DEFAULT 0,
        catalog TEXT,
        summary TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE export_repos (
        export_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        settings_waits INTEGER NOT NULL DEFAULT 0,
        attempt_id TEXT,
        run_after INTEGER NOT NULL DEFAULT 0,
        state TEXT,
        outcome TEXT CHECK (outcome IN ('kept', 'excluded')),
        reason TEXT,
        PRIMARY KEY (export_id, repo_id)
      ) STRICT;
      CREATE UNIQUE INDEX export_repos_cut_name ON export_repos
        (export_id, json_extract(state, '$.captured.repo.name') COLLATE NOCASE)
        WHERE phase = 'cut';
      CREATE INDEX export_repos_due ON export_repos (export_id, run_after, repo_id)
        WHERE phase NOT IN ('done', 'excluded');
      CREATE INDEX export_repos_phase ON export_repos (export_id, phase, repo_id);
      CREATE INDEX export_repos_staged ON export_repos (export_id, repo_id)
        WHERE state IS NOT NULL;
      CREATE TABLE export_chunks (
        export_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        file TEXT NOT NULL,
        seq INTEGER NOT NULL,
        lines INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (export_id, repo_id, file, seq)
      ) STRICT;
      CREATE TABLE export_assets (
        export_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        asset_id INTEGER NOT NULL,
        object_key TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT,
        PRIMARY KEY (export_id, repo_id, asset_id)
      ) STRICT;
      CREATE INDEX export_assets_pending ON export_assets (export_id, repo_id, asset_id)
        WHERE sha256 IS NULL;
      CREATE TABLE export_actors (
        export_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        PRIMARY KEY (export_id, actor_id, repo_id)
      ) STRICT;
      CREATE INDEX export_actors_repo ON export_actors (export_id, repo_id);
      CREATE TABLE export_objects (
        export_id TEXT NOT NULL,
        object_key TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        token TEXT,
        bytes INTEGER,
        sha256 TEXT,
        md5 TEXT,
        PRIMARY KEY (export_id, object_key)
      ) STRICT;
      CREATE INDEX export_objects_repo ON export_objects (export_id, repo_id);
    `,
  },
  {
    version: 17,
    name: "export_object_etags_and_counts",
    sql: `
      ALTER TABLE export_objects ADD COLUMN etag TEXT;
      ALTER TABLE exports ADD COLUMN repo_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE exports ADD COLUMN kept_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE exports ADD COLUMN excluded_count INTEGER NOT NULL DEFAULT 0;
      UPDATE exports SET (repo_count, kept_count, excluded_count) = (
        SELECT count(*), count(*) FILTER (WHERE outcome = 'kept'),
               count(*) FILTER (WHERE outcome = 'excluded')
        FROM export_repos WHERE export_id = exports.export_id
      );
      CREATE TRIGGER export_repos_insert AFTER INSERT ON export_repos
      BEGIN
        UPDATE exports SET repo_count = repo_count + 1,
          kept_count = kept_count + (NEW.outcome IS 'kept'),
          excluded_count = excluded_count + (NEW.outcome IS 'excluded')
        WHERE export_id = NEW.export_id;
      END;
      CREATE TRIGGER export_repos_outcome AFTER UPDATE OF outcome ON export_repos
      WHEN OLD.outcome IS NOT NEW.outcome
      BEGIN
        UPDATE exports SET
          kept_count = kept_count + (NEW.outcome IS 'kept') - (OLD.outcome IS 'kept'),
          excluded_count = excluded_count + (NEW.outcome IS 'excluded') - (OLD.outcome IS 'excluded')
        WHERE export_id = NEW.export_id;
      END;
    `,
  },
];
