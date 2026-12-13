CREATE TABLE ci_data_keys (
        generation INTEGER PRIMARY KEY CHECK (generation >= 1),
        wrapped TEXT NOT NULL,
        nonce TEXT NOT NULL,
        master_key_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        lost_at INTEGER
      , replaced_at INTEGER, replaced_by INTEGER) STRICT;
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
CREATE TABLE ci_repo_epochs (
        repo_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL
      ) STRICT;
CREATE TABLE ci_secret_repos (
        name TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        PRIMARY KEY (name, repo_id)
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
CREATE TABLE ci_variable_repos (
        name TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        PRIMARY KEY (name, repo_id)
      ) STRICT;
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
CREATE TABLE collaborators (
        repo_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        handle TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
        added_at INTEGER NOT NULL,
        PRIMARY KEY (repo_id, principal_id)
      ) STRICT;
CREATE TABLE default_labels (
        position INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL CHECK (length(color) = 6),
        description TEXT
      ) STRICT;
CREATE TABLE event_payloads (
        event_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL CHECK (json_valid(payload)),
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      ) STRICT;
CREATE TABLE forgotten_repos (
        repo_id TEXT PRIMARY KEY,
        forgotten_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE members (
        principal_id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
        added_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE org_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('org', 'user')),
        epoch_gen INTEGER NOT NULL,
        epoch_uuid TEXT NOT NULL,
        acl_version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      , source_seq INTEGER NOT NULL DEFAULT 0, default_labels_set INTEGER NOT NULL DEFAULT 0
        CHECK (default_labels_set IN (0, 1)), reconcile_cursor TEXT, reconcile_pending TEXT) STRICT;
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
CREATE TABLE pending_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        actor_id TEXT,
        action TEXT NOT NULL,
        target_id TEXT NOT NULL,
        details TEXT NOT NULL CHECK (json_valid(details)),
        request_id TEXT
      ) STRICT;
CREATE TABLE quota_assets (
        repo_id TEXT PRIMARY KEY,
        bytes INTEGER NOT NULL CHECK (bytes >= 0),
        epoch_gen INTEGER NOT NULL,
        seq INTEGER NOT NULL
      ) STRICT;
CREATE TABLE quota_confirmed (
        upload_id TEXT PRIMARY KEY,
        confirmed_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE quota_holds (
        upload_id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('reserved', 'charged')),
        bytes INTEGER NOT NULL CHECK (bytes >= 0),
        expires_at INTEGER NOT NULL
      ) STRICT;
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
CREATE TABLE released_repos (
        repo_id TEXT PRIMARY KEY,
        transfer_id TEXT NOT NULL,
        released_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE team_members (
        team_id TEXT NOT NULL REFERENCES teams (team_id),
        principal_id TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (team_id, principal_id)
      ) STRICT;
CREATE TABLE team_repos (
        team_id TEXT NOT NULL REFERENCES teams (team_id),
        repo_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
        added_at INTEGER NOT NULL,
        PRIMARY KEY (team_id, repo_id)
      ) STRICT;
CREATE TABLE teams (
        team_id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE transfer_arrival_collaborators (
        transfer_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        PRIMARY KEY (transfer_id, principal_id)
      ) STRICT;
CREATE TABLE transfer_arrivals (
        transfer_id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('held', 'done')),
        -- The uploads it owes confirmations of, each charged here under its own id.
        owed TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(owed)),
        expires_at INTEGER NOT NULL
      , assets TEXT
        CHECK (assets IS NULL OR json_valid(assets))) STRICT;
CREATE TABLE transfer_ops (
        transfer_id TEXT NOT NULL,
        op TEXT NOT NULL CHECK (op IN ('adopt', 'release')),
        -- What a release handed over (collaborators, storage usage), answered again on a retry.
        handed_over TEXT CHECK (handed_over IS NULL OR json_valid(handed_over)),
        done_at INTEGER NOT NULL,
        PRIMARY KEY (transfer_id, op)
      ) STRICT;
CREATE INDEX ci_minutes_month ON ci_minutes (month, agent_id);
CREATE INDEX ci_secret_repos_repo ON ci_secret_repos (repo_id);
CREATE INDEX ci_variable_repos_repo ON ci_variable_repos (repo_id);
CREATE INDEX collaborators_handle ON collaborators (repo_id, handle COLLATE NOCASE);
CREATE INDEX collaborators_principal ON collaborators (principal_id);
CREATE UNIQUE INDEX default_labels_name ON default_labels (name COLLATE NOCASE);
CREATE INDEX event_payloads_sent ON event_payloads (sent_at) WHERE sent_at IS NOT NULL;
CREATE INDEX members_handle ON members (handle COLLATE NOCASE);
CREATE INDEX members_owners ON members (principal_id) WHERE role = 'owner';
CREATE INDEX quota_confirmed_at ON quota_confirmed (confirmed_at);
CREATE INDEX quota_holds_expiry ON quota_holds (expires_at);
CREATE INDEX quota_holds_repo ON quota_holds (repo_id);
CREATE INDEX team_members_principal ON team_members (principal_id);
CREATE INDEX team_repos_repo ON team_repos (repo_id);
CREATE TABLE ci_retention (
        scope TEXT PRIMARY KEY,
        days INTEGER NOT NULL CHECK (days BETWEEN 7 AND 400),
        updated_at INTEGER NOT NULL
      ) STRICT;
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
      , repo_count INTEGER NOT NULL DEFAULT 0, kept_count INTEGER NOT NULL DEFAULT 0, excluded_count INTEGER NOT NULL DEFAULT 0) STRICT;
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
        md5 TEXT, etag TEXT,
        PRIMARY KEY (export_id, object_key)
      ) STRICT;
CREATE INDEX export_objects_repo ON export_objects (export_id, repo_id);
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
