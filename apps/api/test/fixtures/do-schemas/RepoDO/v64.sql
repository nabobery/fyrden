CREATE TABLE acl_snapshot (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_id TEXT NOT NULL DEFAULT '',
        epoch_gen INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 0,
        pulled_at INTEGER NOT NULL DEFAULT 0,
        roles TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(roles)),
        floor_epoch INTEGER NOT NULL DEFAULT 0,
        floor_version INTEGER NOT NULL DEFAULT 0
      ) STRICT;
CREATE TABLE archive_segments (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        key TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        PRIMARY KEY (run_id, seq)
      ) STRICT;
CREATE TABLE archive_zip_chunks (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        records TEXT NOT NULL CHECK (json_valid(records)),
        PRIMARY KEY (run_id, seq)
      ) STRICT;
CREATE TABLE archive_zip_records (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        record TEXT NOT NULL CHECK (json_valid(record)),
        PRIMARY KEY (run_id, seq)
      ) STRICT;
CREATE TABLE archives (
        run_id TEXT PRIMARY KEY,
        commit_id TEXT NOT NULL,
        format TEXT NOT NULL CHECK (format IN ('tar.gz', 'zip')),
        prefix TEXT NOT NULL,
        network_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('building', 'ready', 'failed', 'deleting')),
        segments INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        leased_until INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE audit_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        epoch_gen INTEGER NOT NULL,
        at INTEGER NOT NULL,
        actor_id TEXT,
        on_behalf_of TEXT,
        act_chain TEXT CHECK (act_chain IS NULL OR json_valid(act_chain)),
        token_id TEXT,
        grant_id TEXT,
        action TEXT NOT NULL,
        target_id TEXT,
        result TEXT NOT NULL,
        details TEXT CHECK (details IS NULL OR json_valid(details)),
        request_id TEXT,
        archived_at INTEGER
      ) STRICT;
CREATE TABLE audit_segments (
        segment_id INTEGER PRIMARY KEY,
        epoch_gen INTEGER NOT NULL,
        from_seq INTEGER NOT NULL,
        to_seq INTEGER NOT NULL CHECK (to_seq >= from_seq),
        r2_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK (state IN ('pending', 'archived')),
        created_at INTEGER NOT NULL,
        archived_at INTEGER
      ) STRICT;
CREATE TABLE change_lists (
        seq INTEGER PRIMARY KEY,
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        limits TEXT NOT NULL,
        truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
        bytes INTEGER NOT NULL,
        body TEXT NOT NULL,
        UNIQUE (base_sha, head_sha, limits)
      ) STRICT;
CREATE TABLE claim_releases (
        pack_id TEXT PRIMARY KEY,
        network_id TEXT NOT NULL,
        up_to INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
CREATE TABLE code_owner_evaluations (
        eval_id INTEGER PRIMARY KEY AUTOINCREMENT,
        merge_base TEXT NOT NULL,
        head TEXT NOT NULL,
        file_blob TEXT NOT NULL,
        version INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'complete', 'none', 'too_large')),
        reason TEXT,
        errors INTEGER NOT NULL DEFAULT 0,
        cursor TEXT,
        partial TEXT,
        totals TEXT,
        unmatched INTEGER NOT NULL DEFAULT 0,
        unmatchable INTEGER NOT NULL DEFAULT 0,
        unmatchable_example TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE code_owner_jobs (
        pr_number INTEGER PRIMARY KEY,
        seq INTEGER NOT NULL,
        requested_at INTEGER NOT NULL,
        asked INTEGER NOT NULL DEFAULT 0
      ) STRICT;
CREATE TABLE code_owner_pointers (
        pr_number INTEGER PRIMARY KEY,
        base_ref TEXT NOT NULL,
        base_tip TEXT NOT NULL,
        head TEXT NOT NULL,
        version INTEGER NOT NULL,
        eval_id INTEGER,
        file_path TEXT,
        file_blob TEXT,
        outcome TEXT,
        reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER
      ) STRICT;
CREATE TABLE code_owner_restore (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        after INTEGER NOT NULL
      ) STRICT;
CREATE TABLE code_owner_rules (
        eval_id INTEGER NOT NULL,
        line INTEGER NOT NULL,
        owners TEXT NOT NULL,
        paths INTEGER NOT NULL,
        example TEXT NOT NULL,
        PRIMARY KEY (eval_id, line)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE collect_requests (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        due_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE comments (
        comment_id INTEGER PRIMARY KEY AUTOINCREMENT,
        number INTEGER NOT NULL,
        author_id TEXT NOT NULL,
        author_root TEXT NOT NULL,
        act_chain TEXT,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      ) STRICT;
CREATE TABLE commits (
    oid BLOB PRIMARY KEY CHECK (length(oid) = 20),
    tree BLOB NOT NULL CHECK (length(tree) = 20),
    parents BLOB NOT NULL CHECK (length(parents) % 20 = 0),
    commit_time INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    level INTEGER NOT NULL,
    signature TEXT
  ) STRICT, WITHOUT ROWID;
CREATE TABLE cursor_keys (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        key BLOB NOT NULL CHECK (length(key) = 32)
      ) STRICT;
CREATE TABLE detach_fence (
        network_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
CREATE TABLE detach_intent (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        operation_id TEXT NOT NULL,
        old_network_id TEXT NOT NULL,
        new_network_id TEXT NOT NULL,
        begun_at INTEGER NOT NULL,
        resolved_at INTEGER
      , run_id TEXT, swapped_at INTEGER) STRICT;
CREATE TABLE ended_transfers (
        transfer_id TEXT PRIMARY KEY,
        landed INTEGER NOT NULL CHECK (landed IN (0, 1)),
        owner_gen INTEGER NOT NULL,
        ended_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE event_payloads (
        event_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL CHECK (json_valid(payload)),
        created_at INTEGER NOT NULL
      , sent_at INTEGER) STRICT;
CREATE TABLE export_holds (
        export_id TEXT PRIMARY KEY,
        fenced_until INTEGER NOT NULL,
        assets_until INTEGER NOT NULL,
        sealed_at INTEGER,
        released_at INTEGER,
        cancelled_at INTEGER,
        created_at INTEGER NOT NULL,
        directory_token TEXT
      ) STRICT, WITHOUT ROWID;
CREATE TABLE feed_audience_pages (
        event_key TEXT NOT NULL,
        page INTEGER NOT NULL CHECK (page >= 1),
        epoch_gen INTEGER NOT NULL,
        owner_gen INTEGER NOT NULL,
        recipients TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (event_key, page)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE feed_participants (
        number INTEGER NOT NULL,
        principal TEXT NOT NULL,
        -- The root identity it counts as (the user its agents act for).
        root TEXT NOT NULL,
        reason TEXT NOT NULL,
        joined_seq INTEGER NOT NULL,
        PRIMARY KEY (number, principal)
      ) STRICT;
CREATE TABLE feed_participation (
        number INTEGER PRIMARY KEY,
        participants INTEGER NOT NULL,
        next_seq INTEGER NOT NULL,
        overflow INTEGER NOT NULL DEFAULT 0,
        reclaimed TEXT
      ) STRICT;
CREATE TABLE feed_threads (
        thread_key TEXT PRIMARY KEY,
        version INTEGER NOT NULL
      ) STRICT;
CREATE TABLE generation (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        template_id TEXT NOT NULL,
        started_at INTEGER NOT NULL
      , abandoned_at INTEGER) STRICT;
CREATE TABLE git_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    network_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE head_follows (
        pr_number INTEGER PRIMARY KEY,
        head_repo_id TEXT NOT NULL,
        head_ref TEXT NOT NULL,
        generation INTEGER NOT NULL,
        follow INTEGER NOT NULL CHECK (follow IN (0, 1)),
        known_sha TEXT,
        requested_at INTEGER NOT NULL,
        next_at INTEGER NOT NULL DEFAULT 0
      , revision INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE import_commits (
        import_id TEXT NOT NULL,
        oid BLOB NOT NULL,
        tree BLOB NOT NULL,
        parents BLOB NOT NULL,
        commit_time INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        level INTEGER NOT NULL,
        signature TEXT,
        staged_at INTEGER NOT NULL,
        PRIMARY KEY (import_id, oid)
      ) STRICT;
CREATE TABLE incoming_references (
        target INTEGER NOT NULL,
        source_repo TEXT NOT NULL,
        source_number INTEGER NOT NULL,
        source_comment INTEGER NOT NULL,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('issue', 'pull')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (target, source_repo, source_kind, source_number, source_comment)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE issue_tombstones (
        number INTEGER PRIMARY KEY,
        version INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL,
        deleted_by TEXT
      , deleted_epoch INTEGER, deleted_seq INTEGER) STRICT;
CREATE TABLE issues (
        number INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT,
        state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
        state_reason TEXT
          CHECK (state_reason IN ('completed', 'not_planned', 'duplicate', 'reopened')),
        duplicate_of INTEGER,
        locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
        lock_reason TEXT CHECK (lock_reason IN ('off-topic', 'too heated', 'resolved', 'spam')),
        author_id TEXT NOT NULL,
        author_root TEXT NOT NULL,
        author_act TEXT,
        closed_at INTEGER,
        closed_by TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, milestone INTEGER,
        CHECK ((duplicate_of IS NOT NULL) = (state = 'closed' AND state_reason = 'duplicate')),
        CHECK ((state = 'closed') = (closed_at IS NOT NULL))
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
CREATE TABLE labels (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL CHECK (length(color) = 6),
        description TEXT,
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE leases (
    lease_id TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    holder TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (lease_id, pack_id)
  ) STRICT;
CREATE TABLE locks (
    name TEXT PRIMARY KEY,
    holder TEXT NOT NULL,
    token TEXT NOT NULL,
    acquired_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE merge_saga_objects (
        saga_id TEXT NOT NULL,
        oid BLOB NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('blob', 'tree', 'commit')),
        data BLOB NOT NULL,
        PRIMARY KEY (saga_id, oid)
      ) STRICT;
CREATE TABLE merge_sagas (
        pr_number INTEGER PRIMARY KEY,
        saga_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed')),
        pull_json TEXT NOT NULL,
        stamps_json TEXT NOT NULL,
        actor_json TEXT NOT NULL,
        base_ref TEXT NOT NULL,
        base_tip TEXT NOT NULL,
        head TEXT NOT NULL,
        up_to_date INTEGER NOT NULL CHECK (up_to_date IN (0, 1)),
        committer_json TEXT NOT NULL,
        committed_at INTEGER NOT NULL,
        key_id TEXT NOT NULL,
        commits BLOB NOT NULL,
        next INTEGER NOT NULL,
        tip TEXT NOT NULL,
        tip_tree TEXT NOT NULL,
        staged_bytes INTEGER NOT NULL,
        staged_objects INTEGER NOT NULL,
        upload_json TEXT,
        result_sha TEXT,
        error_json TEXT,
        failures INTEGER NOT NULL DEFAULT 0,
        reported INTEGER NOT NULL DEFAULT 0 CHECK (reported IN (0, 1)),
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE mergeability (
        pr_number INTEGER PRIMARY KEY,
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('clean', 'conflicts', 'manual', 'unknown', 'error')),
        computed_at INTEGER NOT NULL
      , attempts INTEGER NOT NULL DEFAULT 0, policy_version INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE mergeability_jobs (
        pr_number INTEGER PRIMARY KEY,
        seq INTEGER NOT NULL,
        requested_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE milestones (
        number INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
        due_on INTEGER,
        closed_at INTEGER,
        open_issues INTEGER NOT NULL DEFAULT 0,
        closed_issues INTEGER NOT NULL DEFAULT 0,
        open_pulls INTEGER NOT NULL DEFAULT 0,
        closed_pulls INTEGER NOT NULL DEFAULT 0,
        creator TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK ((state = 'closed') = (closed_at IS NOT NULL))
      ) STRICT;
CREATE TABLE networks (
        network_id TEXT PRIMARY KEY,
        recorded_at INTEGER NOT NULL
      , claim_seq INTEGER NOT NULL DEFAULT 0, released INTEGER NOT NULL DEFAULT 0) STRICT;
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
CREATE TABLE outgoing_pulls (
        base_repo_id TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        head_ref TEXT NOT NULL,
        generation INTEGER NOT NULL, maintainer_can_modify INTEGER NOT NULL DEFAULT 0, author_root TEXT, consent_version INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (base_repo_id, pr_number)
      ) STRICT;
CREATE TABLE outgoing_references (
        source_number INTEGER NOT NULL,
        source_comment INTEGER NOT NULL,
        repo_id TEXT NOT NULL,
        number INTEGER NOT NULL,
        closes INTEGER NOT NULL CHECK (closes IN (0, 1)),
        name TEXT NOT NULL,
        PRIMARY KEY (source_number, source_comment, repo_id, number, name)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE packs (
    pack_id TEXT PRIMARY KEY,
    network_id TEXT NOT NULL,
    r2_key TEXT NOT NULL,
    trailer_sha BLOB CHECK (trailer_sha IS NULL OR length(trailer_sha) = 20),
    origin TEXT NOT NULL DEFAULT 'own' CHECK (origin IN ('own', 'borrowed')),
    kind TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'indexing', 'indexed', 'live',
      'superseded', 'garbage', 'condemned', 'discarded', 'deleted')),
    object_count INTEGER,
    bytes INTEGER,
    fanout BLOB,
    all_reachable INTEGER NOT NULL DEFAULT 0 CHECK (all_reachable IN (0, 1)),
    reachable_as_of INTEGER,
    unit_id TEXT,
    upload_id TEXT,
    created_at INTEGER NOT NULL,
    last_touched_at INTEGER NOT NULL,
    superseded_at INTEGER,
    condemned_at INTEGER
  ) STRICT;
CREATE TABLE pending_commits (
    upload_id TEXT NOT NULL,
    oid BLOB NOT NULL CHECK (length(oid) = 20),
    tree BLOB NOT NULL CHECK (length(tree) = 20),
    parents BLOB NOT NULL CHECK (length(parents) % 20 = 0),
    commit_time INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    level INTEGER NOT NULL,
    signature TEXT,
    PRIMARY KEY (upload_id, oid)
  ) STRICT, WITHOUT ROWID;
CREATE TABLE pull_heads (
        pr_number INTEGER NOT NULL,
        sha TEXT NOT NULL,
        PRIMARY KEY (pr_number, sha)
      ) STRICT;
CREATE TABLE pull_listings (
        listing_id TEXT PRIMARY KEY,
        pr_number INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('files', 'commits')),
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE pull_requests (
        number INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT,
        state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
        draft INTEGER NOT NULL CHECK (draft IN (0, 1)),
        author_id TEXT NOT NULL,
        author_root TEXT NOT NULL,
        author_act TEXT,
        base_ref TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        head_ref TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        head_ref_deleted INTEGER NOT NULL DEFAULT 0 CHECK (head_ref_deleted IN (0, 1)),
        generation INTEGER NOT NULL DEFAULT 1,
        version INTEGER NOT NULL DEFAULT 1,
        closed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      , last_pusher TEXT, last_pusher_grant TEXT, last_push_at INTEGER, merge_commit_sha TEXT, merged_by TEXT, merged_at INTEGER, head_repo_id TEXT, head_ref_version INTEGER, maintainer_can_modify INTEGER NOT NULL DEFAULT 0, approvals_after INTEGER NOT NULL DEFAULT 0, reviews_revision INTEGER NOT NULL DEFAULT 0, locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)), lock_reason TEXT
        CHECK (lock_reason IN ('off-topic', 'too heated', 'resolved', 'spam')), milestone INTEGER) STRICT;
CREATE TABLE reaction_counts (
        target TEXT NOT NULL,
        target_id INTEGER NOT NULL,
        content TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (target, target_id, content)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE reactions (
        id INTEGER PRIMARY KEY,
        target TEXT NOT NULL CHECK (target IN ('subject', 'comment', 'review_comment')),
        target_id INTEGER NOT NULL,
        content TEXT NOT NULL
          CHECK (content IN ('+1', '-1', 'laugh', 'confused', 'heart', 'hooray', 'rocket', 'eyes')),
        principal TEXT NOT NULL,
        act_chain TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (target, target_id, principal, content)
      ) STRICT;
CREATE TABLE ref_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL,
    nonff_version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE reference_closes (
        effect_id TEXT PRIMARY KEY,
        outcome TEXT NOT NULL CHECK (outcome IN ('closed', 'unchanged', 'refused')),
        at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE reference_sources (
        source_repo TEXT NOT NULL,
        source_number INTEGER NOT NULL,
        source_comment INTEGER NOT NULL,
        epoch_gen INTEGER NOT NULL,
        source_seq INTEGER NOT NULL,
        PRIMARY KEY (source_repo, source_number, source_comment)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE reflog (
    seq INTEGER PRIMARY KEY,
    ref TEXT NOT NULL,
    version INTEGER NOT NULL,
    old_oid BLOB,
    new_oid BLOB,
    actor TEXT,
    on_behalf_of TEXT,
    grant_id TEXT,
    token_id TEXT,
    via TEXT CHECK (via IS NULL OR via IN ('push', 'merge', 'api', 'import')),
    upload_id TEXT,
    at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE refollow_bases (
        base_repo_id TEXT PRIMARY KEY,
        after INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
CREATE TABLE refs (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('direct', 'symbolic')),
    oid BLOB CHECK (oid IS NULL OR length(oid) = 20),
    peeled_oid BLOB CHECK (peeled_oid IS NULL OR length(peeled_oid) = 20),
    target TEXT,
    version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((kind = 'direct' AND oid IS NOT NULL AND target IS NULL)
        OR (kind = 'symbolic' AND oid IS NULL AND target IS NOT NULL))
  ) STRICT;
CREATE TABLE repo_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        repo_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        owner_gen INTEGER NOT NULL DEFAULT 1,
        epoch_gen INTEGER NOT NULL,
        write_frozen INTEGER NOT NULL DEFAULT 0 CHECK (write_frozen IN (0, 1)),
        created_at INTEGER NOT NULL
      , epoch_uuid TEXT, source_seq INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0, owner_id TEXT, name TEXT, visibility TEXT
        CHECK (visibility IS NULL OR visibility IN ('public', 'internal', 'private')), pushed_at INTEGER, description TEXT, name_gen INTEGER NOT NULL DEFAULT 0, deleting_at INTEGER, transfer_id TEXT, transfer_to TEXT, next_number INTEGER NOT NULL DEFAULT 1, next_label_id INTEGER NOT NULL DEFAULT 1, next_milestone INTEGER NOT NULL DEFAULT 1, next_reaction_id INTEGER NOT NULL DEFAULT 1, visibility_gen INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE resolved_repos (
        name TEXT PRIMARY KEY,
        repo_id TEXT,
        resolved_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE review_comments (
        comment_id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_number INTEGER NOT NULL,
        thread_id INTEGER NOT NULL,
        in_reply_to INTEGER,
        author_id TEXT NOT NULL,
        author_root TEXT NOT NULL,
        act_chain TEXT,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      ) STRICT;
CREATE TABLE review_request_audiences (
        request_id INTEGER NOT NULL,
        page INTEGER NOT NULL CHECK (page >= 1),
        members TEXT NOT NULL,
        PRIMARY KEY (request_id, page)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE review_request_ids (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_id INTEGER NOT NULL
      ) STRICT;
CREATE TABLE review_requests (
        pr_number INTEGER NOT NULL,
        reviewer_id TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        requested_at INTEGER NOT NULL, reviewer_root TEXT, reasons INTEGER NOT NULL DEFAULT 1, request_id INTEGER,
        PRIMARY KEY (pr_number, reviewer_id)
      ) STRICT;
CREATE TABLE review_team_epochs (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_id TEXT NOT NULL,
        owner_gen INTEGER NOT NULL,
        observed INTEGER NOT NULL,
        reconciled INTEGER,
        cursor INTEGER NOT NULL DEFAULT 0
      ) STRICT;
CREATE TABLE review_team_requests (
        request_id INTEGER PRIMARY KEY,
        pr_number INTEGER NOT NULL,
        team_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        reasons INTEGER NOT NULL DEFAULT 1,
        owner_gen INTEGER NOT NULL,
        members INTEGER NOT NULL,
        audience INTEGER NOT NULL CHECK (audience IN (0, 1)),
        requested_by TEXT NOT NULL,
        requested_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE review_threads (
        thread_id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_number INTEGER NOT NULL,
        commit_sha TEXT NOT NULL,
        path TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('LEFT', 'RIGHT')),
        line INTEGER NOT NULL,
        start_line INTEGER,
        resolved_at INTEGER,
        resolved_by TEXT,
        version INTEGER NOT NULL DEFAULT 1
      , merge_base_sha TEXT) STRICT;
CREATE TABLE reviews (
        review_id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_number INTEGER NOT NULL,
        reviewer_id TEXT NOT NULL,
        reviewer_root TEXT NOT NULL,
        by_agent INTEGER NOT NULL CHECK (by_agent IN (0, 1)),
        act_chain TEXT,
        state TEXT NOT NULL CHECK (state IN ('APPROVED', 'CHANGES_REQUESTED', 'COMMENTED')),
        commit_sha TEXT NOT NULL,
        body TEXT,
        submitted_at INTEGER NOT NULL,
        dismissed_at INTEGER,
        dismissed_by TEXT,
        dismissal_message TEXT,
        version INTEGER NOT NULL DEFAULT 1
      ) STRICT;
CREATE TABLE revision_imports (
        pr_number INTEGER PRIMARY KEY,
        head_repo_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        ref_version INTEGER NOT NULL,
        sha TEXT NOT NULL,
        pusher TEXT,
        pusher_grant TEXT,
        step TEXT NOT NULL CHECK (step IN ('snapshot', 'share', 'adopt', 'graph', 'publish')),
        lease_id TEXT,
        state TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        requested_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE revision_notices (
        base_repo_id TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        ref_version INTEGER NOT NULL,
        sha TEXT,
        pusher TEXT,
        pusher_grant TEXT,
        pushed INTEGER NOT NULL CHECK (pushed IN (0, 1)),
        next_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (base_repo_id, pr_number)
      ) STRICT;
CREATE TABLE rule_suites (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        upload_id TEXT NOT NULL,
        ref TEXT NOT NULL,
        before_sha TEXT,
        after_sha TEXT,
        actor_id TEXT NOT NULL,
        pushed_at INTEGER NOT NULL,
        refused INTEGER NOT NULL,
        evaluations TEXT NOT NULL,
        UNIQUE (upload_id, ref)
      ) STRICT;
CREATE TABLE ruleset_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL
      ) STRICT;
CREATE TABLE rulesets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        body TEXT NOT NULL CHECK (json_valid(body)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE shallow (
    oid BLOB PRIMARY KEY CHECK (length(oid) = 20)
  ) STRICT, WITHOUT ROWID;
CREATE TABLE stack_land_pulls (
        pr_number INTEGER NOT NULL,
        land_id TEXT NOT NULL,
        head_version INTEGER,
        PRIMARY KEY (pr_number, land_id)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE stack_lands (
        land_id TEXT PRIMARY KEY,
        state TEXT NOT NULL
          CHECK (state IN ('running', 'paused', 'completed', 'aborted', 'failed')),
        version INTEGER NOT NULL,
        numbers TEXT NOT NULL CHECK (json_valid(numbers)),
        trunk TEXT NOT NULL,
        options_json TEXT NOT NULL CHECK (json_valid(options_json)),
        actor_json TEXT NOT NULL CHECK (json_valid(actor_json)),
        identities_json TEXT NOT NULL CHECK (json_valid(identities_json)),
        land_json TEXT NOT NULL CHECK (json_valid(land_json)),
        rebase_json TEXT CHECK (rebase_json IS NULL OR json_valid(rebase_json)),
        detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
        waiting_since INTEGER,
        failures INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE storage_owed (
        upload_id TEXT PRIMARY KEY,
        bytes INTEGER NOT NULL,
        owed_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE subject_assignees (
        number INTEGER NOT NULL,
        principal TEXT NOT NULL,
        root TEXT NOT NULL,
        assigned_at INTEGER NOT NULL,
        PRIMARY KEY (number, principal)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE subject_labels (
        number INTEGER NOT NULL,
        label_id INTEGER NOT NULL,
        PRIMARY KEY (number, label_id)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE uploads (
    upload_id TEXT PRIMARY KEY,
    pack_id TEXT,
    r2_key TEXT,
    multipart_id TEXT,
    principal TEXT NOT NULL,
    grant_id TEXT,
    token_id TEXT,
    quota_reservation_id TEXT,
    commands TEXT NOT NULL,
    atomic INTEGER NOT NULL DEFAULT 0 CHECK (atomic IN (0, 1)),
    state TEXT NOT NULL CHECK (state IN ('open', 'indexing', 'indexed', 'committed',
      'rejected', 'expired')),
    trailer_sha BLOB CHECK (trailer_sha IS NULL OR length(trailer_sha) = 20),
    cursor BLOB,
    deps TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE view_merged (
        pack_id TEXT PRIMARY KEY,
        into_pack_id TEXT NOT NULL,
        merged_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
CREATE TABLE webhook_blobs (
        hash TEXT PRIMARY KEY,
        text_json TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        retain_until INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
CREATE TABLE webhook_ids (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last INTEGER NOT NULL
      ) STRICT;
CREATE TABLE webhooks (
        hook_id INTEGER PRIMARY KEY,
        url TEXT NOT NULL,
        events TEXT NOT NULL,
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        config_version INTEGER NOT NULL,
        secrets TEXT NOT NULL,
        api_host TEXT NOT NULL,
        disabled_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
CREATE INDEX archives_created ON archives (created_at);
CREATE UNIQUE INDEX archives_live ON archives (commit_id, format, prefix)
        WHERE state <> 'deleting';
CREATE INDEX audit_log_archived ON audit_log (archived_at) WHERE archived_at IS NOT NULL;
CREATE INDEX audit_log_unarchived ON audit_log (seq) WHERE archived_at IS NULL;
CREATE INDEX audit_segments_archived ON audit_segments (archived_at) WHERE state = 'archived';
CREATE INDEX audit_segments_from ON audit_segments (from_seq);
CREATE INDEX audit_segments_pending ON audit_segments (from_seq) WHERE state = 'pending';
CREATE INDEX audit_segments_to ON audit_segments (to_seq);
CREATE UNIQUE INDEX code_owner_evaluations_key
        ON code_owner_evaluations (merge_base, head, file_blob, version);
CREATE INDEX code_owner_jobs_due ON code_owner_jobs (requested_at, pr_number);
CREATE INDEX code_owner_pointers_eval ON code_owner_pointers (eval_id);
CREATE INDEX comments_number ON comments (number, comment_id);
CREATE INDEX event_payloads_sent ON event_payloads (sent_at) WHERE sent_at IS NOT NULL;
CREATE INDEX feed_audience_pages_expiry ON feed_audience_pages (expires_at);
CREATE INDEX feed_participants_joined ON feed_participants (number, joined_seq);
CREATE INDEX import_commits_staged ON import_commits (staged_at);
CREATE INDEX incoming_references_source
        ON incoming_references (source_repo, source_number, source_comment);
CREATE INDEX issues_state ON issues (state, number);
CREATE INDEX issues_updated ON issues (state, updated_at, number);
CREATE INDEX jobs_due ON jobs (state, next_run_at);
CREATE UNIQUE INDEX labels_name ON labels (name COLLATE NOCASE);
CREATE INDEX leases_pack ON leases (pack_id, expires_at);
CREATE INDEX mergeability_jobs_waiting ON mergeability_jobs (requested_at, pr_number);
CREATE INDEX milestones_due ON milestones (state, ifnull(due_on, 9007199254740991), number);
CREATE UNIQUE INDEX milestones_title ON milestones (title);
CREATE INDEX outgoing_pulls_head ON outgoing_pulls (head_ref);
CREATE INDEX packs_state ON packs (state, created_at);
CREATE INDEX packs_unit ON packs (unit_id) WHERE unit_id IS NOT NULL;
CREATE INDEX pull_listings_comparison
        ON pull_listings (pr_number, kind, base_sha, head_sha, created_at);
CREATE INDEX pull_listings_created ON pull_listings (created_at);
CREATE INDEX pull_requests_base ON pull_requests (base_ref, state);
CREATE INDEX pull_requests_head ON pull_requests (head_ref, state);
CREATE INDEX pull_requests_head_repo ON pull_requests (head_repo_id, state, number);
CREATE INDEX pull_requests_state ON pull_requests (state, number);
CREATE INDEX pull_requests_updated ON pull_requests (state, updated_at, number);
CREATE INDEX reactions_content ON reactions (target, target_id, content, id);
CREATE INDEX reactions_target ON reactions (target, target_id, id);
CREATE INDEX reflog_at ON reflog (at);
CREATE INDEX reflog_ref ON reflog (ref, seq);
CREATE INDEX refollow_bases_due ON refollow_bases (next_at);
CREATE INDEX refs_oid ON refs (oid);
CREATE INDEX resolved_repos_at ON resolved_repos (resolved_at);
CREATE INDEX review_comments_pr ON review_comments (pr_number, comment_id);
CREATE INDEX review_comments_thread ON review_comments (thread_id, comment_id);
CREATE UNIQUE INDEX review_requests_id ON review_requests (request_id);
CREATE INDEX review_team_requests_owner ON review_team_requests (owner_gen);
CREATE INDEX review_team_requests_pr ON review_team_requests (pr_number, owner_gen);
CREATE INDEX review_threads_pr ON review_threads (pr_number, thread_id);
CREATE INDEX reviews_by_reviewer
        ON reviews (pr_number, reviewer_id, by_agent, state, review_id)
        WHERE dismissed_at IS NULL;
CREATE INDEX reviews_by_reviewer_head
        ON reviews (pr_number, reviewer_id, by_agent, commit_sha, state, review_id)
        WHERE dismissed_at IS NULL;
CREATE INDEX reviews_pr ON reviews (pr_number, review_id);
CREATE INDEX reviews_standing
        ON reviews (pr_number, reviewer_root, by_agent, state, review_id)
        WHERE dismissed_at IS NULL;
CREATE INDEX reviews_standing_head
        ON reviews (pr_number, reviewer_root, by_agent, commit_sha, state, review_id)
        WHERE dismissed_at IS NULL;
CREATE INDEX revision_imports_waiting ON revision_imports (requested_at, pr_number);
CREATE UNIQUE INDEX rulesets_name ON rulesets (name);
CREATE INDEX stack_lands_state ON stack_lands (state, created_at);
CREATE INDEX uploads_expiry ON uploads (state, expires_at);
CREATE INDEX view_merged_into ON view_merged (into_pack_id, merged_at);
CREATE INDEX webhook_blobs_retain ON webhook_blobs (retain_until);
CREATE TRIGGER issues_milestone_delete AFTER DELETE ON issues
        WHEN OLD.milestone IS NOT NULL
      BEGIN
        UPDATE milestones SET open_issues = open_issues - (OLD.state = 'open'),
          closed_issues = closed_issues - (OLD.state <> 'open') WHERE number = OLD.milestone;
      END;
CREATE TRIGGER issues_milestone_insert AFTER INSERT ON issues
        WHEN NEW.milestone IS NOT NULL
      BEGIN
        UPDATE milestones SET open_issues = open_issues + (NEW.state = 'open'),
          closed_issues = closed_issues + (NEW.state <> 'open') WHERE number = NEW.milestone;
      END;
CREATE TRIGGER issues_milestone_update AFTER UPDATE OF state, milestone ON issues
        WHEN OLD.milestone IS NOT NEW.milestone OR OLD.state IS NOT NEW.state
      BEGIN
        UPDATE milestones SET open_issues = open_issues - (OLD.state = 'open'),
          closed_issues = closed_issues - (OLD.state <> 'open') WHERE number = OLD.milestone;
        UPDATE milestones SET open_issues = open_issues + (NEW.state = 'open'),
          closed_issues = closed_issues + (NEW.state <> 'open') WHERE number = NEW.milestone;
      END;
CREATE TRIGGER pull_requests_milestone_delete AFTER DELETE ON pull_requests
        WHEN OLD.milestone IS NOT NULL
      BEGIN
        UPDATE milestones SET open_pulls = open_pulls - (OLD.state = 'open'),
          closed_pulls = closed_pulls - (OLD.state <> 'open') WHERE number = OLD.milestone;
      END;
CREATE TRIGGER pull_requests_milestone_insert AFTER INSERT ON pull_requests
        WHEN NEW.milestone IS NOT NULL
      BEGIN
        UPDATE milestones SET open_pulls = open_pulls + (NEW.state = 'open'),
          closed_pulls = closed_pulls + (NEW.state <> 'open') WHERE number = NEW.milestone;
      END;
CREATE TRIGGER pull_requests_milestone_update AFTER UPDATE OF state, milestone ON pull_requests
        WHEN OLD.milestone IS NOT NEW.milestone OR OLD.state IS NOT NEW.state
      BEGIN
        UPDATE milestones SET open_pulls = open_pulls - (OLD.state = 'open'),
          closed_pulls = closed_pulls - (OLD.state <> 'open') WHERE number = OLD.milestone;
        UPDATE milestones SET open_pulls = open_pulls + (NEW.state = 'open'),
          closed_pulls = closed_pulls + (NEW.state <> 'open') WHERE number = NEW.milestone;
      END;
CREATE TRIGGER reactions_count_delete AFTER DELETE ON reactions
      BEGIN
        UPDATE reaction_counts SET count = count - 1
          WHERE target = OLD.target AND target_id = OLD.target_id AND content = OLD.content;
      END;
CREATE TRIGGER reactions_count_insert AFTER INSERT ON reactions
      BEGIN
        INSERT INTO reaction_counts (target, target_id, content, count)
          VALUES (NEW.target, NEW.target_id, NEW.content, 1)
          ON CONFLICT (target, target_id, content) DO UPDATE SET count = count + 1;
      END;
CREATE TABLE code_owner_request_jobs (
        pr_number INTEGER PRIMARY KEY,
        seq INTEGER NOT NULL,
        requested_at INTEGER NOT NULL,
        state TEXT CHECK (state IS NULL OR json_valid(state))
      ) STRICT;
CREATE INDEX code_owner_request_jobs_due
        ON code_owner_request_jobs (requested_at, pr_number);
CREATE TABLE code_owner_asked (
        pr_number INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('principal', 'team')),
        id TEXT NOT NULL,
        asked_at INTEGER NOT NULL,
        PRIMARY KEY (pr_number, kind, id)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE code_owner_waiting (
        pr_number INTEGER PRIMARY KEY,
        reason TEXT NOT NULL CHECK (reason IN ('room', 'reviewers'))
      ) STRICT;
CREATE TABLE watchers (
        principal TEXT PRIMARY KEY,
        root TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('participating', 'watching', 'ignoring')),
        epoch_gen INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX watchers_level ON watchers (level, revision, principal);
      CREATE TABLE preference_recovery (
        grp TEXT PRIMARY KEY CHECK (grp IN ('watches', 'issues', 'pulls')),
        target_epoch INTEGER NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('clear', 'import')),
        cursor TEXT
      ) STRICT, WITHOUT ROWID;
      ALTER TABLE issues ADD COLUMN conversation_id TEXT;
      ALTER TABLE pull_requests ADD COLUMN conversation_id TEXT;
      CREATE TABLE thread_preferences (
        principal TEXT NOT NULL,
        conversation TEXT NOT NULL,
        number INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull')),
        root TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('subscribed', 'unsubscribed')),
        epoch_gen INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (principal, conversation)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX thread_preferences_thread
        ON thread_preferences (conversation, state, revision, principal);
      CREATE INDEX thread_preferences_kind ON thread_preferences (kind, principal, conversation);
      CREATE TABLE preference_versions (
        principal TEXT PRIMARY KEY,
        issues_version INTEGER NOT NULL DEFAULT 0,
        pulls_version INTEGER NOT NULL DEFAULT 0,
        ignore_version INTEGER NOT NULL DEFAULT 0
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE thread_forgets (
        conversation TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull'))
      ) STRICT, WITHOUT ROWID;

      -- Digests for watchers past the pushed tier: each window's threads per kind (by
      -- restore generation, each with the lowest floor of its events), its buckets (counts and
      -- marks; sealed 1 when published or empty, 2 when discarded with audiences off), the
      -- credit each kind spends recording them (wanted: asked for; pending: a request not yet
      -- answered), and deleted conversations whose rows are left to cleanup.
      CREATE TABLE digest_windows (
        win INTEGER NOT NULL,
        epoch_gen INTEGER NOT NULL,
        subject TEXT NOT NULL CHECK (subject IN ('issue', 'pull')),
        threads INTEGER NOT NULL,
        live INTEGER NOT NULL,
        truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
        incomplete INTEGER NOT NULL CHECK (incomplete IN (0, 1)),
        sealed INTEGER NOT NULL CHECK (sealed IN (0, 1, 2)),
        PRIMARY KEY (win, epoch_gen, subject)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX digest_windows_due ON digest_windows (sealed, epoch_gen, win);
      CREATE INDEX digest_windows_generation ON digest_windows (epoch_gen);
      CREATE TABLE digest_threads (
        win INTEGER NOT NULL,
        epoch_gen INTEGER NOT NULL,
        subject TEXT NOT NULL CHECK (subject IN ('issue', 'pull')),
        conversation TEXT NOT NULL,
        number INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        actors TEXT NOT NULL,
        many INTEGER NOT NULL CHECK (many IN (0, 1)),
        floor_revision INTEGER NOT NULL,
        floor_principal TEXT NOT NULL,
        PRIMARY KEY (win, epoch_gen, subject, conversation)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX digest_threads_newest ON digest_threads (win, epoch_gen, subject, last_at, conversation);
      CREATE INDEX digest_threads_floor
        ON digest_threads (win, epoch_gen, subject, floor_revision, floor_principal);
      CREATE INDEX digest_threads_conversation ON digest_threads (conversation);
      CREATE TABLE digest_credit (
        subject TEXT PRIMARY KEY CHECK (subject IN ('issue', 'pull')),
        epoch_gen INTEGER NOT NULL,
        units INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        wanted INTEGER NOT NULL CHECK (wanted IN (0, 1)),
        pending TEXT,
        retry_at INTEGER NOT NULL,
        refusals INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE digest_forgets (
        conversation TEXT PRIMARY KEY,
        subject TEXT NOT NULL CHECK (subject IN ('issue', 'pull'))
      ) STRICT, WITHOUT ROWID;
CREATE TABLE path_lists (
        tree_sha TEXT NOT NULL,
        limits TEXT NOT NULL,
        epoch_gen INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('building', 'complete', 'capped', 'walk_only')),
        reason TEXT,
        cursor TEXT,
        visited INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        slices INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (tree_sha, limits)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE path_list_segments (
        tree_sha TEXT NOT NULL,
        limits TEXT NOT NULL,
        first INTEGER NOT NULL,
        count INTEGER NOT NULL,
        body BLOB NOT NULL,
        PRIMARY KEY (tree_sha, limits, first)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE releases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tag_name TEXT NOT NULL UNIQUE,
        name TEXT,
        body TEXT,
        draft INTEGER NOT NULL CHECK (draft IN (0, 1)),
        prerelease INTEGER NOT NULL CHECK (prerelease IN (0, 1)),
        author TEXT NOT NULL,
        tag_oid BLOB,
        commit_oid BLOB,
        published_at INTEGER,
        version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK ((draft = 1 AND tag_oid IS NULL AND commit_oid IS NULL AND published_at IS NULL)
            OR (draft = 0 AND tag_oid IS NOT NULL AND commit_oid IS NOT NULL AND published_at IS NOT NULL))
      ) STRICT;
CREATE INDEX releases_order ON releases (draft, published_at, id);
CREATE TABLE release_asset_counters (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        asset_bytes INTEGER NOT NULL CHECK (asset_bytes >= 0),
        usage_seq INTEGER NOT NULL,
        told_seq INTEGER NOT NULL,
        retain_until INTEGER,
        early_purge_at INTEGER
      ) STRICT;
CREATE TABLE release_asset_retained (
        object_id TEXT PRIMARY KEY,
        bytes INTEGER NOT NULL,
        purge_after INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
CREATE INDEX release_asset_retained_due ON release_asset_retained (purge_after);
CREATE TABLE release_assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        release_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        name_fold TEXT NOT NULL,
        content_type TEXT NOT NULL,
        object_id TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        uploader TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (release_id, name_fold)
      ) STRICT;
CREATE TABLE release_asset_uploads (
        upload_id TEXT PRIMARY KEY,
        release_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        name_fold TEXT NOT NULL,
        content_type TEXT NOT NULL,
        replace_existing INTEGER NOT NULL CHECK (replace_existing IN (0, 1)),
        bytes INTEGER NOT NULL,
        part_bytes INTEGER NOT NULL,
        object_id TEXT NOT NULL,
        multipart_id TEXT NOT NULL,
        principal TEXT NOT NULL,
        token_id TEXT NOT NULL,
        grant_id TEXT,
        epoch_gen INTEGER NOT NULL,
        completion_token TEXT,
        parts TEXT,
        settle_after INTEGER,
        state TEXT NOT NULL CHECK (state IN ('receiving', 'completing', 'completed', 'aborted')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
CREATE INDEX release_asset_uploads_due ON release_asset_uploads (state, expires_at);
CREATE TABLE blame_runs (
        run_id TEXT PRIMARY KEY,
        commit_oid BLOB NOT NULL,
        blob_oid BLOB CHECK (blob_oid IS NULL OR length(blob_oid) = 20),
        path TEXT NOT NULL,
        engine_version INTEGER NOT NULL,
        epoch_gen INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        checkpoint_key TEXT,
        checkpoint_bytes INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('initializing', 'running', 'done', 'lost')),
        lines INTEGER NOT NULL,
        settled_ranges INTEGER NOT NULL,
        unresolved_lines INTEGER NOT NULL,
        attempt_generation INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        touched_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        UNIQUE (commit_oid, path, engine_version, epoch_gen)
      ) STRICT;
CREATE INDEX blame_runs_expiry ON blame_runs (expires_at);
CREATE INDEX blame_runs_touched ON blame_runs (touched_at);
CREATE TABLE commit_statuses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sha TEXT NOT NULL,
        context TEXT NOT NULL,
        context_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'success', 'failure', 'error')),
        description TEXT,
        target_url TEXT,
        creator_id TEXT NOT NULL,
        creator_root TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
CREATE INDEX commit_statuses_context ON commit_statuses (sha, context_key, id);
CREATE TABLE check_summaries (
        sha TEXT NOT NULL,
        name_key TEXT NOT NULL,
        source TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('status', 'check')),
        attempt INTEGER CHECK (attempt >= 1),
        status TEXT NOT NULL CHECK (status IN ('queued', 'in_progress', 'completed')),
        conclusion TEXT CHECK (conclusion IN ('success', 'failure', 'neutral', 'cancelled',
          'skipped', 'timed_out', 'action_required', 'error')),
        settled TEXT CHECK (settled IN ('success', 'failure', 'neutral', 'cancelled', 'skipped',
          'timed_out', 'action_required', 'error')),
        settled_attempt INTEGER,
        settled_actor_id TEXT,
        status_id INTEGER,
        actor_id TEXT,
        details_url TEXT,
        updated_at INTEGER NOT NULL, output TEXT CHECK (output IS NULL OR json_valid(output)),
        PRIMARY KEY (sha, name_key, source),
        CHECK ((status = 'completed') = (conclusion IS NOT NULL)),
        CHECK ((kind = 'check') = (attempt IS NOT NULL)),
        CHECK ((kind = 'status') = (status_id IS NOT NULL))
      ) STRICT, WITHOUT ROWID;
CREATE INDEX check_summaries_settled ON check_summaries (sha, settled);
CREATE TABLE check_attempts (
        sha TEXT NOT NULL,
        name_key TEXT NOT NULL,
        source TEXT NOT NULL,
        attempt INTEGER NOT NULL CHECK (attempt >= 1),
        start_key TEXT NOT NULL,
        PRIMARY KEY (sha, name_key, source, attempt),
        UNIQUE (sha, name_key, source, start_key)
      ) STRICT, WITHOUT ROWID;
CREATE TABLE pull_checks (
        pr_number INTEGER PRIMARY KEY,
        head_sha TEXT NOT NULL,
        failing TEXT NOT NULL,
        holders TEXT NOT NULL
      ) STRICT;
CREATE INDEX pull_requests_open_head ON pull_requests (head_sha) WHERE state = 'open';
CREATE TABLE ci_runs (
        run_id TEXT PRIMARY KEY,
        sha TEXT NOT NULL,
        workflow_path TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
CREATE TABLE concurrency_groups (
        group_key TEXT PRIMARY KEY,
        group_name TEXT NOT NULL,
        owner_run TEXT,
        owner_key TEXT,
        generation INTEGER,
        hold_ms INTEGER,
        cancel_requested_at INTEGER,
        release_deadline INTEGER,
        pending_run TEXT,
        pending_key TEXT,
        pending_since INTEGER,
        pending_hold_ms INTEGER,
        updated_at INTEGER NOT NULL,
        CHECK ((owner_run IS NULL) = (owner_key IS NULL) AND (owner_run IS NULL) = (generation IS NULL)),
        CHECK ((pending_run IS NULL) = (pending_key IS NULL)),
        CHECK (owner_run IS NOT NULL OR pending_run IS NULL)
      ) STRICT, WITHOUT ROWID;
CREATE INDEX concurrency_groups_owner ON concurrency_groups (owner_run);
CREATE INDEX concurrency_groups_pending ON concurrency_groups (pending_run);
CREATE INDEX concurrency_groups_deadline ON concurrency_groups (release_deadline);
CREATE TABLE concurrency_receipts (
        group_key TEXT NOT NULL,
        run_id TEXT NOT NULL,
        owner_key TEXT NOT NULL,
        outcome TEXT NOT NULL
          CHECK (outcome IN ('owner', 'pending', 'displaced', 'evicted', 'released')),
        generation INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (group_key, run_id, owner_key)
      ) STRICT, WITHOUT ROWID;
CREATE INDEX concurrency_receipts_run ON concurrency_receipts (run_id);
CREATE TABLE concurrency_signals (
        run_id TEXT NOT NULL,
        owner_key TEXT NOT NULL,
        group_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('acquired', 'cancel', 'displaced', 'evicted')),
        generation INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, owner_key, group_key, kind, generation)
      ) STRICT, WITHOUT ROWID;
CREATE INDEX concurrency_signals_due ON concurrency_signals (next_at);
CREATE TABLE concurrency_leases (
        run_id TEXT PRIMARY KEY,
        lease_expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
CREATE INDEX concurrency_leases_due ON concurrency_leases (lease_expires_at);
CREATE TABLE ci_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        generation INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE ci_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('push', 'pull_request', 'schedule',
          'workflow_dispatch', 'schedule_refresh')),
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done')),
        outcome TEXT,
        actor_id TEXT,
        facts TEXT NOT NULL,
        resolved TEXT,
        pass INTEGER NOT NULL DEFAULT 0,
        file INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        faults INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        done_at INTEGER,
        CHECK ((state = 'done') = (done_at IS NOT NULL))
      ) STRICT;
      CREATE INDEX ci_events_pending ON ci_events (id) WHERE state = 'pending';
      CREATE INDEX ci_events_done ON ci_events (done_at) WHERE state = 'done';
      CREATE TABLE ci_event_runs (
        event_id INTEGER NOT NULL,
        trigger_kind TEXT NOT NULL,
        workflow_path TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        run_number INTEGER NOT NULL,
        workflow_blob TEXT NOT NULL,
        approval INTEGER NOT NULL DEFAULT 0 CHECK (approval IN (0, 1)),
        outcome TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        PRIMARY KEY (event_id, trigger_kind, workflow_path)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE ci_run_specs (
        run_id TEXT PRIMARY KEY,
        spec TEXT NOT NULL,
        source TEXT NOT NULL
      ) STRICT;
      CREATE TABLE ci_run_numbers (
        workflow_path TEXT PRIMARY KEY,
        last INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE ci_trigger_cache (
        blob TEXT PRIMARY KEY,
        triggers TEXT NOT NULL,
        used_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX ci_trigger_cache_used ON ci_trigger_cache (used_at);
      CREATE TABLE ci_schedules (
        workflow_path TEXT NOT NULL,
        cron TEXT NOT NULL,
        idx INTEGER NOT NULL,
        workflow_blob TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        next_at INTEGER NOT NULL,
        last_fired_at INTEGER,
        disabled TEXT CHECK (disabled IN ('inactive', 'actor_lost', 'unreachable')),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workflow_path, cron)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX ci_schedules_due ON ci_schedules (next_at) WHERE disabled IS NULL;
      CREATE TABLE ci_schedule_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        refreshed_event INTEGER NOT NULL DEFAULT 0,
        off_seen INTEGER NOT NULL DEFAULT 0 CHECK (off_seen IN (0, 1))
      ) STRICT;
      CREATE TABLE ci_schedule_fires (
        workflow_path TEXT PRIMARY KEY,
        last_fired_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE ci_approvals (
        run_id TEXT PRIMARY KEY,
        event_id INTEGER NOT NULL,
        pull_number INTEGER NOT NULL,
        trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('pull_request', 'pull_request_target')),
        workflow_path TEXT NOT NULL,
        binding TEXT,
        state TEXT NOT NULL
          CHECK (state IN ('waiting', 'approved', 'superseded', 'cancelled', 'expired')),
        decided_by TEXT,
        decided_at INTEGER,
        delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX ci_approvals_waiting
        ON ci_approvals (pull_number, trigger_kind, workflow_path, event_id) WHERE state = 'waiting';
      CREATE INDEX ci_approvals_undelivered ON ci_approvals (run_id) WHERE delivered = 0;
      CREATE TABLE ci_approval_feed (
        pull_number INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL,
        actor TEXT
      ) STRICT;
      CREATE TABLE ci_approval_holders (
        pull_number INTEGER NOT NULL,
        principal TEXT NOT NULL,
        PRIMARY KEY (pull_number, principal)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX pull_requests_merged_author ON pull_requests (author_root)
        WHERE state = 'merged';
      ALTER TABLE ci_runs ADD COLUMN state_seq INTEGER NOT NULL DEFAULT 0 CHECK (state_seq >= 0);
      ALTER TABLE ci_runs ADD COLUMN status TEXT
        CHECK (status IN ('waiting', 'queued', 'pending', 'in_progress', 'completed'));
      ALTER TABLE ci_runs ADD COLUMN conclusion TEXT
        CHECK (conclusion IN ('success', 'failure', 'cancelled'));
      ALTER TABLE ci_runs ADD COLUMN event TEXT;
      ALTER TABLE ci_runs ADD COLUMN actor_id TEXT;
      ALTER TABLE ci_runs ADD COLUMN head_branch TEXT;
      ALTER TABLE ci_runs ADD COLUMN completed_at INTEGER;
      ALTER TABLE ci_runs ADD COLUMN summary TEXT CHECK (summary IS NULL OR json_valid(summary));
      CREATE INDEX ci_runs_sha ON ci_runs (sha, run_id);
      CREATE INDEX ci_runs_workflow ON ci_runs (workflow_path, run_id);
      CREATE INDEX ci_runs_active ON ci_runs (run_id)
        WHERE status IN ('waiting', 'queued', 'pending', 'in_progress');
      ALTER TABLE ci_runs ADD COLUMN told TEXT CHECK (told IS NULL OR json_valid(told));
      ALTER TABLE ci_runs ADD COLUMN retention_days INTEGER
        CHECK (retention_days IS NULL OR retention_days BETWEEN 7 AND 400);
      CREATE TABLE check_expiry (
        sha TEXT PRIMARY KEY,
        anchor_at INTEGER,
        retention_days INTEGER NOT NULL CHECK (retention_days BETWEEN 7 AND 400),
        open_prs INTEGER NOT NULL DEFAULT 0 CHECK (open_prs >= 0),
        open_since INTEGER,
        returned INTEGER NOT NULL DEFAULT 0 CHECK (returned IN (0, 1)),
        held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1)),
        gen INTEGER NOT NULL DEFAULT 0 CHECK (gen >= 0),
        purge_gen INTEGER CHECK (purge_gen IS NULL OR purge_gen < gen),
        held_check_at INTEGER CHECK (held = 0 OR held_check_at IS NOT NULL)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX check_expiry_anchor ON check_expiry (anchor_at)
        WHERE anchor_at IS NOT NULL AND (open_prs = 0 OR returned = 1) AND held = 0;
      CREATE INDEX check_expiry_deadline ON check_expiry (anchor_at + retention_days * 86400000)
        WHERE anchor_at IS NOT NULL AND (open_prs = 0 OR returned = 1) AND held = 0;
      CREATE INDEX check_expiry_purging ON check_expiry (sha) WHERE purge_gen IS NOT NULL;
      CREATE INDEX check_expiry_open ON check_expiry (open_since - anchor_at)
        WHERE open_prs > 0 AND returned = 0 AND held = 0 AND anchor_at IS NOT NULL;
      CREATE INDEX check_expiry_held ON check_expiry (held_check_at) WHERE held = 1;
      ALTER TABLE commit_statuses ADD COLUMN gen INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE check_summaries ADD COLUMN gen INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE check_attempts ADD COLUMN gen INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX commit_statuses_gen ON commit_statuses (sha, gen);
      CREATE INDEX check_attempts_gen ON check_attempts (sha, gen);
      ALTER TABLE acl_snapshot ADD COLUMN ci_retention TEXT
        CHECK (ci_retention IS NULL OR json_valid(ci_retention));
      INSERT OR IGNORE INTO jobs (job_id, kind, state, cursor, next_run_at, created_at, updated_at)
        SELECT 'checks_backfill', 'checks_backfill', 'queued', NULL,
          CAST(strftime('%s', 'now') AS INTEGER) * 1000,
          CAST(strftime('%s', 'now') AS INTEGER) * 1000,
          CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE EXISTS (SELECT 1 FROM check_summaries);
      CREATE TRIGGER check_expiry_pull_insert AFTER INSERT ON pull_requests
        WHEN NEW.state = 'open'
      BEGIN
        UPDATE check_expiry SET
          open_since = CASE WHEN open_prs = 0 AND
            (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = NEW.head_sha) > 0
            THEN NEW.updated_at ELSE open_since END,
          returned = CASE WHEN open_prs = 0 AND
            (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = NEW.head_sha) > 0
            THEN 1 ELSE returned END,
          open_prs = (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = NEW.head_sha)
        WHERE sha = NEW.head_sha;
      END;
      CREATE TRIGGER check_expiry_pull_update AFTER UPDATE OF state, head_sha ON pull_requests
        WHEN OLD.state = 'open' OR NEW.state = 'open'
      BEGIN
        UPDATE check_expiry SET
          open_since = CASE WHEN open_prs = 0 AND
            (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = OLD.head_sha) > 0
            THEN NEW.updated_at ELSE open_since END,
          returned = CASE WHEN open_prs = 0 AND
            (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = OLD.head_sha) > 0
            THEN 1 ELSE returned END,
          open_prs = (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = OLD.head_sha)
        WHERE sha = OLD.head_sha;
        UPDATE check_expiry SET
          open_since = CASE WHEN open_prs = 0 AND
            (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = NEW.head_sha) > 0
            THEN NEW.updated_at ELSE open_since END,
          returned = CASE WHEN open_prs = 0 AND
            (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = NEW.head_sha) > 0
            THEN 1 ELSE returned END,
          open_prs = (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = NEW.head_sha)
        WHERE sha = NEW.head_sha;
      END;
      CREATE TRIGGER check_expiry_pull_delete AFTER DELETE ON pull_requests
        WHEN OLD.state = 'open'
      BEGIN
        UPDATE check_expiry SET
          open_since = CASE WHEN open_prs = 0 AND
            (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = OLD.head_sha) > 0
            THEN NULL ELSE open_since END,
          returned = CASE WHEN open_prs = 0 AND
            (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = OLD.head_sha) > 0
            THEN 1 ELSE returned END,
          open_prs = (SELECT count(*) FROM pull_requests WHERE state = 'open' AND head_sha = OLD.head_sha)
        WHERE sha = OLD.head_sha;
      END;
