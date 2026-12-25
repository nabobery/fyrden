import { GIT_STORAGE_TABLES_V1 } from "@fyrden/adapters-cloudflare/git";
import type { DoMigration } from "@fyrden/adapters-cloudflare/migrations";

/**
 * RepoDO schema. Released migrations never change; add a new version instead.
 * Every released version gets a fixture in test/fixtures/do-schemas/RepoDO/.
 */
export const repoSchema: readonly DoMigration[] = [
  {
    version: 1,
    name: "repo_meta",
    sql: `
      CREATE TABLE repo_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        repo_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        owner_gen INTEGER NOT NULL DEFAULT 1,
        epoch_gen INTEGER NOT NULL,
        write_frozen INTEGER NOT NULL DEFAULT 0 CHECK (write_frozen IN (0, 1)),
        created_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 2,
    // Refs, reflog, pack registry, commit graph, uploads, leases, locks and
    // jobs. The SQL lives with the adapters that query it and is frozen.
    name: "git_storage",
    sql: GIT_STORAGE_TABLES_V1,
  },
  {
    version: 3,
    // The repository entity that events snapshot, the event sequence, the
    // outbox and its drain state, payloads too large for a queue message,
    // and the append-only audit log.
    name: "events",
    sql: `
      ALTER TABLE repo_meta ADD COLUMN epoch_uuid TEXT;
      ALTER TABLE repo_meta ADD COLUMN source_seq INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE repo_meta ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE repo_meta ADD COLUMN owner_id TEXT;
      ALTER TABLE repo_meta ADD COLUMN name TEXT;
      ALTER TABLE repo_meta ADD COLUMN visibility TEXT
        CHECK (visibility IS NULL OR visibility IN ('public', 'internal', 'private'));
      ALTER TABLE repo_meta ADD COLUMN pushed_at INTEGER;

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
        created_at INTEGER NOT NULL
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
    `,
  },
  {
    version: 4,
    // Audit archive segments: which rows go into which R2 object, recorded
    // before the object is written, so a retried write is the same object.
    name: "audit_archive",
    sql: `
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

      CREATE INDEX audit_log_archived ON audit_log (archived_at) WHERE archived_at IS NOT NULL;
      CREATE INDEX audit_log_unarchived ON audit_log (seq) WHERE archived_at IS NULL;
      CREATE INDEX audit_segments_archived ON audit_segments (archived_at) WHERE state = 'archived';
      CREATE INDEX audit_segments_pending ON audit_segments (from_seq) WHERE state = 'pending';
      CREATE INDEX audit_segments_to ON audit_segments (to_seq);
      CREATE INDEX audit_segments_from ON audit_segments (from_seq);
    `,
  },
  {
    version: 5,
    // Repository settings: the description, and the directory's rename
    // count of the name recorded (renames can arrive out of order).
    name: "repo_settings",
    sql: `
      ALTER TABLE repo_meta ADD COLUMN description TEXT;
      ALTER TABLE repo_meta ADD COLUMN name_gen INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 6,
    // When the repository's deletion froze it (its tombstone was emitted),
    // and every fork network it was ever in (a detach moves it to a new
    // one), for its deletion to leave them all.
    name: "repo_deletion",
    sql: `
      ALTER TABLE repo_meta ADD COLUMN deleting_at INTEGER;

      CREATE TABLE networks (
        network_id TEXT PRIMARY KEY,
        recorded_at INTEGER NOT NULL
      ) STRICT;

      INSERT OR IGNORE INTO networks (network_id, recorded_at)
        SELECT network_id, updated_at FROM git_meta
        UNION ALL SELECT DISTINCT network_id, 0 FROM packs
        UNION ALL SELECT json_extract(CAST(cursor AS TEXT), '$.oldNetworkId'), 0 FROM jobs
          WHERE kind = 'detach' AND cursor IS NOT NULL AND json_valid(CAST(cursor AS TEXT))
            AND json_extract(CAST(cursor AS TEXT), '$.oldNetworkId') IS NOT NULL;
    `,
  },
  {
    version: 7,
    // The ACL snapshot this repository decides access from: pulled from its
    // account's object, with when it was pulled (its age bounds staleness;
    // 0: none), and the floor no snapshot may be below: the newest
    // (epoch_gen, version) seen, from a pull or an invalidation.
    name: "acl_snapshot",
    sql: `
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
    `,
  },
  {
    version: 8,
    // Archives of a commit (tar.gz or zip, under a top directory), built by
    // the `archive` job: one segment per slice, each attempt under its own
    // key below the run's scratch prefix in its network
    // (`net/<network_id>/scratch/<run_id>/<seq>-<attempt>`), the published
    // one recorded in `archive_segments`, served in order. A download
    // leases its archive; pruning marks an archive `deleting` (no longer
    // found) before it deletes its objects. A zip's central directory
    // records wait in `archive_zip_records` until the last segment.
    name: "archives",
    sql: `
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
      CREATE UNIQUE INDEX archives_live ON archives (commit_id, format, prefix)
        WHERE state <> 'deleting';
      CREATE INDEX archives_created ON archives (created_at);

      CREATE TABLE archive_segments (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        key TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        PRIMARY KEY (run_id, seq)
      ) STRICT;

      CREATE TABLE archive_zip_records (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        record TEXT NOT NULL CHECK (json_valid(record)),
        PRIMARY KEY (run_id, seq)
      ) STRICT;
    `,
  },
  {
    version: 9,
    // A repository generated from a template: it takes no write but the
    // generation's own first commit until that commit is made, so a failed
    // generation can be deleted without losing anyone's push.
    name: "generation",
    sql: `
      CREATE TABLE generation (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        template_id TEXT NOT NULL,
        started_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 10,
    // Rulesets on the repository's refs, as JSON; `ruleset_version` counts
    // every change, so a push checked against one version is refused when
    // another is current at its commit.
    name: "rulesets",
    sql: `
      CREATE TABLE rulesets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        body TEXT NOT NULL CHECK (json_valid(body)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX rulesets_name ON rulesets (name);

      CREATE TABLE ruleset_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL
      ) STRICT;

    `,
  },
  {
    version: 11,
    // The transfer moving the repository (its id and the account it goes
    // to), set with `write_frozen` while it moves; transfers that ended
    // (landed, in owner generation `owner_gen`, or called off), so a step
    // run again or late is recognized and changes nothing.
    name: "repo_transfer",
    sql: `
      ALTER TABLE repo_meta ADD COLUMN transfer_id TEXT;
      ALTER TABLE repo_meta ADD COLUMN transfer_to TEXT;

      CREATE TABLE ended_transfers (
        transfer_id TEXT PRIMARY KEY,
        landed INTEGER NOT NULL CHECK (landed IN (0, 1)),
        owner_gen INTEGER NOT NULL,
        ended_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 12,
    // A generation settled as abandoned (its request could not confirm it,
    // and no first commit was made): its commit is refused from then on, so
    // the repository can be deleted without losing a late one.
    name: "generation_abandoned",
    sql: `
      ALTER TABLE generation ADD COLUMN abandoned_at INTEGER;
    `,
  },
  {
    version: 13,
    // When a stored payload's event was sent: the payload is kept for a
    // retention from then (consumers fetch it by the event's id), and
    // never deleted before. Payloads stored before this version whose event
    // is no longer in the outbox (matched by its id) count as sent when
    // they were stored.
    name: "event_payloads_sent_at",
    sql: `
      ALTER TABLE event_payloads ADD COLUMN sent_at INTEGER;
      UPDATE event_payloads SET sent_at = created_at
        WHERE event_key NOT IN (
          SELECT json_extract(event, '$.id.sourceId') || ':' ||
            json_extract(event, '$.id.epochGen') || ':' ||
            json_extract(event, '$.id.sourceSeq')
          FROM outbox);
      CREATE INDEX event_payloads_sent ON event_payloads (sent_at) WHERE sent_at IS NOT NULL;
    `,
  },
  {
    version: 14,
    // What `evaluate` rulesets would have refused of a push's ref updates
    // (one row per upload and ref, its rules' findings as JSON), the newest kept.
    name: "rule_suites",
    sql: `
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
    `,
  },
  {
    version: 15,
    // Committed uploads whose bytes the account has not been told of yet:
    // written in the commit's transaction, removed once it confirms them.
    name: "storage_owed",
    sql: `
      CREATE TABLE storage_owed (
        upload_id TEXT PRIMARY KEY,
        bytes INTEGER NOT NULL,
        owed_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 16,
    // Pull requests between branches of the repository. Numbers come from
    // `next_number` (shared with issues), allocated in the transaction that
    // opens one; `refs/pull/<number>/head` follows the head branch while
    // the pull request is open.
    name: "pull_requests",
    sql: `
      ALTER TABLE repo_meta ADD COLUMN next_number INTEGER NOT NULL DEFAULT 1;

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
      ) STRICT;
      CREATE INDEX pull_requests_head ON pull_requests (head_ref, state);
      CREATE INDEX pull_requests_state ON pull_requests (state, number);
    `,
  },
  {
    version: 17,
    // Reviews of pull requests (each bound to the head commit it reviewed;
    // a dismissal keeps the review and records who dismissed it and why),
    // the reviews requested of people and agents, and every head each pull
    // request has had (a review may name an earlier one; kept with the pull
    // request, unlike the reflog).
    name: "pull_request_reviews",
    sql: `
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
      CREATE INDEX reviews_pr ON reviews (pr_number, review_id);

      CREATE TABLE pull_heads (
        pr_number INTEGER NOT NULL,
        sha TEXT NOT NULL,
        PRIMARY KEY (pr_number, sha)
      ) STRICT;

      INSERT INTO pull_heads (pr_number, sha) SELECT number, head_sha FROM pull_requests;

      CREATE TABLE review_requests (
        pr_number INTEGER NOT NULL,
        reviewer_id TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        requested_at INTEGER NOT NULL,
        PRIMARY KEY (pr_number, reviewer_id)
      ) STRICT;
    `,
  },
  {
    version: 18,
    // Conversation comments on pull requests (issues share them), numbered
    // across the repository as GitHub's comment ids are.
    name: "comments",
    sql: `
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
      CREATE INDEX comments_number ON comments (number, comment_id);
    `,
  },
  {
    version: 19,
    // Comparisons a pull request's file or commit listing was started on,
    // so its later pages compare the same commits: a page's cursor names
    // one by a random id the server made (a cursor cannot name commits of
    // its own choosing). Kept a day; a listing of the same comparison is
    // reused, and the repository keeps a bounded number.
    name: "pull_listings",
    sql: `
      CREATE TABLE pull_listings (
        listing_id TEXT PRIMARY KEY,
        pr_number INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('files', 'commits')),
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX pull_listings_created ON pull_listings (created_at);
      CREATE INDEX pull_listings_comparison
        ON pull_listings (pr_number, kind, base_sha, head_sha, created_at);
    `,
  },
  {
    version: 20,
    // Merging pull requests: who made each head what it is (its opening, a
    // push to its branch, or a reopening that took a newer head), so a
    // merge can ask for an approval from someone else after it (unknown for
    // pull requests opened before this, which no approval comes after), and
    // the merge itself once made.
    name: "pull_request_merges",
    sql: `
      ALTER TABLE pull_requests ADD COLUMN last_pusher TEXT;
      ALTER TABLE pull_requests ADD COLUMN last_pusher_grant TEXT;
      ALTER TABLE pull_requests ADD COLUMN last_push_at INTEGER;
      ALTER TABLE pull_requests ADD COLUMN merge_commit_sha TEXT;
      ALTER TABLE pull_requests ADD COLUMN merged_by TEXT;
      ALTER TABLE pull_requests ADD COLUMN merged_at INTEGER;
    `,
  },
  {
    version: 21,
    // Whether each open pull request merges cleanly, for the pair of base
    // tip and head it was worked out for, and the pull requests waiting for
    // it (one row each: a newer request replaces an older one, keeping its
    // place in the queue).
    name: "mergeability",
    sql: `
      CREATE TABLE mergeability (
        pr_number INTEGER PRIMARY KEY,
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('clean', 'conflicts', 'manual', 'unknown', 'error')),
        computed_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE mergeability_jobs (
        pr_number INTEGER PRIMARY KEY,
        seq INTEGER NOT NULL,
        requested_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX mergeability_jobs_waiting ON mergeability_jobs (requested_at, pr_number);
      -- Each branch update finds the open pull requests it is the base of.
      CREATE INDEX pull_requests_base ON pull_requests (base_ref, state);
    `,
  },
  {
    version: 22,
    // Comments on pull requests' diffs: each thread is anchored to lines of
    // one file, on one side, at a head the pull request has had (kept when
    // its comments are deleted, until the last one is), and is resolved or
    // not as a whole; its comments are the first and the replies.
    name: "review_comments",
    sql: `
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
      ) STRICT;
      CREATE INDEX review_threads_pr ON review_threads (pr_number, thread_id);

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
      CREATE INDEX review_comments_pr ON review_comments (pr_number, comment_id);
      CREATE INDEX review_comments_thread ON review_comments (thread_id, comment_id);
    `,
  },
  {
    version: 23,
    // Pull requests between repositories of a fork network.
    //
    // In the base: the repository a pull request's head branch is in (null:
    // this one) and the last revision of it applied (its ref-state version
    // there), the imports of a head's revision (its packs borrowed, its
    // commit graph copied, then published as the pull request's head), and
    // the commit rows an import has copied so far (kept apart until the
    // import publishes, so the commit graph only ever holds whole histories).
    //
    // The base tells the head's repository to follow the branch (opened,
    // reopened) or not (closed, merged), from the transaction of the change
    // until it is told.
    //
    // In the head's repository: the pull requests its branches are heads
    // of, and the revisions of them still to be told to the base.
    name: "fork_pulls",
    sql: `
      ALTER TABLE pull_requests ADD COLUMN head_repo_id TEXT;
      ALTER TABLE pull_requests ADD COLUMN head_ref_version INTEGER;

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
      CREATE INDEX revision_imports_waiting ON revision_imports (requested_at, pr_number);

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
      CREATE INDEX import_commits_staged ON import_commits (staged_at);

      CREATE TABLE collect_requests (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        due_at INTEGER NOT NULL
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
      ) STRICT;

      CREATE TABLE outgoing_pulls (
        base_repo_id TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        head_ref TEXT NOT NULL,
        generation INTEGER NOT NULL,
        PRIMARY KEY (base_repo_id, pr_number)
      ) STRICT;
      CREATE INDEX outgoing_pulls_head ON outgoing_pulls (head_ref);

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
    `,
  },
  {
    version: 24,
    // Rebase merges: one saga per pull request (the latest kept), with
    // everything that decides its commits' bytes fixed when it starts, and
    // the objects it has made so far, published together as one push at
    // its end.
    name: "merge_sagas",
    sql: `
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

      CREATE TABLE merge_saga_objects (
        saga_id TEXT NOT NULL,
        oid BLOB NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('blob', 'tree', 'commit')),
        data BLOB NOT NULL,
        PRIMARY KEY (saga_id, oid)
      ) STRICT;
    `,
  },
  {
    version: 25,
    // The repository's webhooks: where events go, which, whether they are
    // on, the version of that configuration (each change bumps it), and
    // their signing secrets, sealed (one, or two while one is replaced).
    name: "webhooks",
    sql: `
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

      CREATE TABLE webhook_ids (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 26,
    // Maintainer edits: whether a pull request's author lets the base's
    // maintainers write its head branch (in another repository). The head's
    // repository keeps its own copy with the registration, with the author's
    // root identity and the pull request's version it was told at (a copy
    // told late never replaces a newer one). A request to tell the head's
    // repository is told apart from the one replacing it by its revision
    // (the pull request's version when it was made).
    name: "maintainer_edits",
    sql: `
      ALTER TABLE pull_requests ADD COLUMN maintainer_can_modify INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE outgoing_pulls ADD COLUMN maintainer_can_modify INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE outgoing_pulls ADD COLUMN author_root TEXT;
      ALTER TABLE outgoing_pulls ADD COLUMN consent_version INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE head_follows ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 27,
    // Activity feeds: each pull request's feed version (bumped by every
    // change of it that means something for a feed, so feeds apply them in
    // order), and who takes part in it (its author, reviewers asked or
    // reviewing, commenters, the mentioned; 100 at most), told of its
    // activity.
    name: "feed",
    sql: `
      CREATE TABLE feed_threads (
        thread_key TEXT PRIMARY KEY,
        version INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE feed_participants (
        number INTEGER NOT NULL,
        principal TEXT NOT NULL,
        -- The root identity it counts as (the user its agents act for).
        root TEXT NOT NULL,
        reason TEXT NOT NULL,
        joined_seq INTEGER NOT NULL,
        PRIMARY KEY (number, principal)
      ) STRICT;
      -- The root identity each reviewer asked counts as (a user's agent: that user).
      ALTER TABLE review_requests ADD COLUMN reviewer_root TEXT;
    `,
  },
  {
    version: 28,
    // What a merge reads of a pull request's reviews. Approvals given for
    // an earlier base: a retarget records the pull request's last review
    // then, and no approval up to it counts (the reviews stay listed as
    // they were). A revision bumped with each review that can count
    // submitted or dismissed, which a merge compares instead of reading
    // every review, and the indexes it finds each reviewer's latest reviews
    // by (of any head and of one head), seeking rather than reading them
    // all. The merge base a base-side thread's lines are of (the comparison
    // it was started on), so it goes outdated when the base branch moves
    // the merge base though the head stays. Everything starts empty, with
    // no backfill, only because the pull request tables it extends (from
    // version 16) ship in the same release: no store holds reviews made
    // before it.
    name: "review_standing",
    sql: `
      ALTER TABLE pull_requests ADD COLUMN approvals_after INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE pull_requests ADD COLUMN reviews_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE review_threads ADD COLUMN merge_base_sha TEXT;
      CREATE INDEX reviews_standing
        ON reviews (pr_number, reviewer_root, by_agent, state, review_id)
        WHERE dismissed_at IS NULL;
      CREATE INDEX reviews_standing_head
        ON reviews (pr_number, reviewer_root, by_agent, commit_sha, state, review_id)
        WHERE dismissed_at IS NULL;
    `,
  },
  {
    version: 29,
    // Following a restored head's pull requests again. In the base: its
    // open pull requests whose head is in another repository, a page at a
    // time in number order (that repository, restored, asks for them). In
    // the head's repository: the members of its network still to ask, each
    // from the pull request it got to, one that could not be asked waiting
    // until `next_at`.
    name: "fork_pull_recovery",
    sql: `
      CREATE INDEX pull_requests_head_repo ON pull_requests (head_repo_id, state, number);

      CREATE TABLE refollow_bases (
        base_repo_id TEXT PRIMARY KEY,
        after INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX refollow_bases_due ON refollow_bases (next_at);
    `,
  },
  {
    version: 30,
    // The borrowed packs a view compaction merged, each with the pack that
    // holds its objects now (one hop: merging that one again moves its
    // packs on to the new output) and when it was merged. An import of a
    // head that still names a merged pack reads it through that pack while
    // the view reads it, and borrows it again otherwise. One pack keeps a
    // bounded number, those most recently merged into it (the oldest are
    // dropped: borrowed again if named). Rows go when the row of the pack
    // they were merged into is deleted, and all of them on detach.
    // And the claims on its network's packs the retire job gave up (in the
    // transaction that deleted the pack's row), each kept until the network
    // has been told, with the latest claim sequence the repository had
    // learnt of that network then (the network drops a claim made at it or
    // before, never one made again since); for each network, that latest
    // sequence (`claim_seq`, from the network's claims) and how many
    // claims the retire job has given up (`released`: an import whose
    // share saw another count shares again before it adopts).
    name: "view_merged",
    sql: `
      CREATE TABLE view_merged (
        pack_id TEXT PRIMARY KEY,
        into_pack_id TEXT NOT NULL,
        merged_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX view_merged_into ON view_merged (into_pack_id, merged_at);

      CREATE TABLE claim_releases (
        pack_id TEXT PRIMARY KEY,
        network_id TEXT NOT NULL,
        up_to INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      ALTER TABLE networks ADD COLUMN claim_seq INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE networks ADD COLUMN released INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 31,
    // A mergeability result past the budgets (`unknown`) or unreadable
    // (`error`) is worked out again later: how many times in a row its pair
    // came to that (each delay doubles), and the version of the budgets it
    // was worked out under (0 before this: worked out again when asked for).
    name: "mergeability_retries",
    sql: `
      ALTER TABLE mergeability ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE mergeability ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 32,
    // The changes between two commits that a pull request's file listing
    // worked out from their trees (see `ChangeLists`), found by the two
    // commits and the listing limits used. A bounded number and size are
    // kept; the oldest (lowest `seq`) go first.
    name: "change_lists",
    sql: `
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
    `,
  },
  {
    version: 33,
    // Issues, numbered with pull requests from `repo_meta.next_number`; a
    // deleted issue leaves a tombstone for good (numbers are never reused,
    // and feeds check it when they show the issue's items). Conversations
    // of pull requests lock too. Listings sorted by update read an index
    // per state on both tables.
    name: "issues",
    sql: `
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
        updated_at INTEGER NOT NULL,
        CHECK ((duplicate_of IS NOT NULL) = (state = 'closed' AND state_reason = 'duplicate')),
        CHECK ((state = 'closed') = (closed_at IS NOT NULL))
      ) STRICT;
      CREATE INDEX issues_state ON issues (state, number);
      CREATE INDEX issues_updated ON issues (state, updated_at, number);
      CREATE TABLE issue_tombstones (
        number INTEGER PRIMARY KEY,
        version INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL,
        deleted_by TEXT
      ) STRICT;
      ALTER TABLE pull_requests ADD COLUMN locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1));
      ALTER TABLE pull_requests ADD COLUMN lock_reason TEXT
        CHECK (lock_reason IN ('off-topic', 'too heated', 'resolved', 'spam'));
      CREATE INDEX pull_requests_updated ON pull_requests (state, updated_at, number);
    `,
  },
  {
    version: 34,
    // Labels, milestones and assignees of issues and pull requests (one
    // number sequence, so kept by number). Label ids and milestone numbers
    // come from counters and are never reused: deleting one is one row, and
    // what pointed at it reads as nothing. Milestone counts, of issues and
    // of pull requests apart (each shown only to a caller that reads that
    // kind), are kept by triggers on both tables, so no change of state can
    // miss them.
    name: "labels_milestones_assignees",
    sql: `
      ALTER TABLE repo_meta ADD COLUMN next_label_id INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE repo_meta ADD COLUMN next_milestone INTEGER NOT NULL DEFAULT 1;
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
      CREATE UNIQUE INDEX labels_name ON labels (name COLLATE NOCASE);
      CREATE TABLE subject_labels (
        number INTEGER NOT NULL,
        label_id INTEGER NOT NULL,
        PRIMARY KEY (number, label_id)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE subject_assignees (
        number INTEGER NOT NULL,
        principal TEXT NOT NULL,
        root TEXT NOT NULL,
        assigned_at INTEGER NOT NULL,
        PRIMARY KEY (number, principal)
      ) STRICT, WITHOUT ROWID;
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
      CREATE UNIQUE INDEX milestones_title ON milestones (title);
      -- Listed by due date, those without one last.
      CREATE INDEX milestones_due ON milestones (state, ifnull(due_on, 9007199254740991), number);
      ALTER TABLE issues ADD COLUMN milestone INTEGER;
      ALTER TABLE pull_requests ADD COLUMN milestone INTEGER;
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
      CREATE TRIGGER issues_milestone_delete AFTER DELETE ON issues
        WHEN OLD.milestone IS NOT NULL
      BEGIN
        UPDATE milestones SET open_issues = open_issues - (OLD.state = 'open'),
          closed_issues = closed_issues - (OLD.state <> 'open') WHERE number = OLD.milestone;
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
      CREATE TRIGGER pull_requests_milestone_delete AFTER DELETE ON pull_requests
        WHEN OLD.milestone IS NOT NULL
      BEGIN
        UPDATE milestones SET open_pulls = open_pulls - (OLD.state = 'open'),
          closed_pulls = closed_pulls - (OLD.state <> 'open') WHERE number = OLD.milestone;
      END;
    `,
  },
  {
    version: 35,
    // Reactions to issues and pull requests (by number), conversation
    // comments and diff comments: one per principal, content and target.
    // Ids come from a counter and are never reused (a deletion by id cannot
    // reach a later reaction); the counts each target answers with are kept
    // by triggers (a count back at 0 stays; a target's go with it).
    name: "reactions",
    sql: `
      ALTER TABLE repo_meta ADD COLUMN next_reaction_id INTEGER NOT NULL DEFAULT 1;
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
      CREATE INDEX reactions_target ON reactions (target, target_id, id);
      CREATE INDEX reactions_content ON reactions (target, target_id, content, id);
      CREATE TABLE reaction_counts (
        target TEXT NOT NULL,
        target_id INTEGER NOT NULL,
        content TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (target, target_id, content)
      ) STRICT, WITHOUT ROWID;
      CREATE TRIGGER reactions_count_insert AFTER INSERT ON reactions
      BEGIN
        INSERT INTO reaction_counts (target, target_id, content, count)
          VALUES (NEW.target, NEW.target_id, NEW.content, 1)
          ON CONFLICT (target, target_id, content) DO UPDATE SET count = count + 1;
      END;
      CREATE TRIGGER reactions_count_delete AFTER DELETE ON reactions
      BEGIN
        UPDATE reaction_counts SET count = count - 1
          WHERE target = OLD.target AND target_id = OLD.target_id AND content = OLD.content;
      END;
    `,
  },
  {
    version: 36,
    // References between issues and pull requests. `outgoing_references`:
    // what each of this repository's sources (an issue's or pull request's
    // body, comment 0, or a conversation comment) names, here (whether it
    // exists yet or not) or in another repository, under each name it was
    // written with (empty for `#N`; each keeps where it pointed then), and
    // whether it closes it. `incoming_references`: what
    // names each of this repository's issues and pull requests, from here
    // or from another repository, whose sets arrive in order of the
    // source's events (`reference_sources` keeps the last applied).
    // `reference_closes`: each close another repository's merge asked of
    // this one, by its effect, with what came of it (a repeat answers the
    // same). `resolved_repos`: other repositories' names as texts here last
    // resolved them (a merge reads them, however long after). `cursor_keys`:
    // the key listing cursors are sealed with. A target's references are
    // kept by source repository and kind, so a listing passes over those a
    // reader may not see a group at a time.
    name: "references",
    sql: `
      CREATE TABLE outgoing_references (
        source_number INTEGER NOT NULL,
        source_comment INTEGER NOT NULL,
        repo_id TEXT NOT NULL,
        number INTEGER NOT NULL,
        closes INTEGER NOT NULL CHECK (closes IN (0, 1)),
        name TEXT NOT NULL,
        PRIMARY KEY (source_number, source_comment, repo_id, number, name)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE incoming_references (
        target INTEGER NOT NULL,
        source_repo TEXT NOT NULL,
        source_number INTEGER NOT NULL,
        source_comment INTEGER NOT NULL,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('issue', 'pull')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (target, source_repo, source_kind, source_number, source_comment)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX incoming_references_source
        ON incoming_references (source_repo, source_number, source_comment);
      CREATE TABLE reference_closes (
        effect_id TEXT PRIMARY KEY,
        outcome TEXT NOT NULL CHECK (outcome IN ('closed', 'unchanged', 'refused')),
        at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE resolved_repos (
        name TEXT PRIMARY KEY,
        repo_id TEXT,
        resolved_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX resolved_repos_at ON resolved_repos (resolved_at);
      CREATE TABLE cursor_keys (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        key BLOB NOT NULL CHECK (length(key) = 32)
      ) STRICT;
      CREATE TABLE reference_sources (
        source_repo TEXT NOT NULL,
        source_number INTEGER NOT NULL,
        source_comment INTEGER NOT NULL,
        epoch_gen INTEGER NOT NULL,
        source_seq INTEGER NOT NULL,
        PRIMARY KEY (source_repo, source_number, source_comment)
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    version: 37,
    // A thread's participants counted (`feed_participation`): how many it
    // keeps, the sequence the next to join takes, how many joins the cap
    // refused (of principals not already in), and the readers it last
    // reclaimed the places of those who no longer read with (their ACL's
    // key), so a join reads one row rather than counting the thread's
    // participants. Their index in join
    // order serves reading them a page at a time.
    name: "feed_participation",
    sql: `
      CREATE TABLE feed_participation (
        number INTEGER PRIMARY KEY,
        participants INTEGER NOT NULL,
        next_seq INTEGER NOT NULL,
        overflow INTEGER NOT NULL DEFAULT 0,
        reclaimed TEXT
      ) STRICT;
      INSERT INTO feed_participation (number, participants, next_seq)
        SELECT number, count(*), max(joined_seq) + 1 FROM feed_participants GROUP BY number;
      CREATE INDEX feed_participants_joined ON feed_participants (number, joined_seq);
    `,
  },
  {
    version: 38,
    // Activity feed recipients past those an event carries
    // (`feed_audience_pages`): each page's entries frozen with the event
    // (keyed by its full id), with the restore and ownership generations it
    // was made in and when it may go (a day after the event's delivery
    // deadline). Only the event's feed effects read them.
    name: "feed_audience_pages",
    sql: `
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
      CREATE INDEX feed_audience_pages_expiry ON feed_audience_pages (expires_at);
    `,
  },
  {
    version: 39,
    // Webhook capture blobs (`webhook_blobs`): long text values webhook
    // captures name by the hash of their JSON encoding, each kept once until
    // a day after the latest delivery deadline of an event naming it.
    name: "webhook_blobs",
    sql: `
      CREATE TABLE webhook_blobs (
        hash TEXT PRIMARY KEY,
        text_json TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        retain_until INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX webhook_blobs_retain ON webhook_blobs (retain_until);
    `,
  },
  {
    version: 40,
    // Reviews asked of teams. Every request takes an id never used again
    // (`review_request_ids`; a principal's too, existing ones numbered
    // here) and its reasons (bit 1: someone asked; existing ones were).
    // A team's request (`review_team_requests`) keeps the team as it was
    // asked (stable id, slug and name), the ownership generation it was
    // asked under (another owner's are no one's) and how many members it
    // asked; its members as they were then (`review_request_audiences`,
    // pages of ids) until it ends or its pull request merges.
    // `review_team_epochs`: the account's restore generation
    // its team requests were last checked against, and the one seen since,
    // for the ownership they were seen under.
    name: "review_team_requests",
    sql: `
      ALTER TABLE review_requests ADD COLUMN reasons INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE review_requests ADD COLUMN request_id INTEGER;
      UPDATE review_requests SET request_id = rowid;
      CREATE UNIQUE INDEX review_requests_id ON review_requests (request_id);
      CREATE TABLE review_request_ids (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_id INTEGER NOT NULL
      ) STRICT;
      INSERT INTO review_request_ids (id, next_id)
        SELECT 1, coalesce(max(request_id), 0) + 1 FROM review_requests;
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
      CREATE INDEX review_team_requests_pr ON review_team_requests (pr_number, owner_gen);
      CREATE INDEX review_team_requests_owner ON review_team_requests (owner_gen);
      CREATE TABLE review_request_audiences (
        request_id INTEGER NOT NULL,
        page INTEGER NOT NULL CHECK (page >= 1),
        members TEXT NOT NULL,
        PRIMARY KEY (request_id, page)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE review_team_epochs (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_id TEXT NOT NULL,
        owner_gen INTEGER NOT NULL,
        observed INTEGER NOT NULL,
        reconciled INTEGER,
        cursor INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `,
  },
  {
    version: 41,
    // Who owns what each open pull request changes, worked out in the
    // background. `code_owner_jobs`: the pull requests to work out (a
    // newer request bumps `seq`; `asked` for a draft whose result was read).
    // `code_owner_evaluations`: one per (merge base, head, CODEOWNERS blob,
    // evaluator version), content-addressed; its checkpoint while pending
    // (the diff's cursor, the counts so far, the totals) and its outcome.
    // `code_owner_rules`: a finished evaluation's counts per deciding rule.
    // `code_owner_pointers`: what each pull request shows, for the base
    // branch, base tip, head and version it was worked out for: an
    // evaluation and the file's location, or an outcome reached before
    // one could be keyed (`merge_base` too large, unreadable).
    // `code_owner_restore`: where a restore's scan of open pull requests is.
    name: "code_owners",
    sql: `
      CREATE TABLE code_owner_jobs (
        pr_number INTEGER PRIMARY KEY,
        seq INTEGER NOT NULL,
        requested_at INTEGER NOT NULL,
        asked INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX code_owner_jobs_due ON code_owner_jobs (requested_at, pr_number);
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
      CREATE UNIQUE INDEX code_owner_evaluations_key
        ON code_owner_evaluations (merge_base, head, file_blob, version);
      CREATE TABLE code_owner_rules (
        eval_id INTEGER NOT NULL,
        line INTEGER NOT NULL,
        owners TEXT NOT NULL,
        paths INTEGER NOT NULL,
        example TEXT NOT NULL,
        PRIMARY KEY (eval_id, line)
      ) STRICT, WITHOUT ROWID;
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
      CREATE INDEX code_owner_pointers_eval ON code_owner_pointers (eval_id);
      CREATE TABLE code_owner_restore (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        after INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 42,
    // A zip's records wait for its last slice in rows of many
    // (`archive_zip_chunks`, keyed by each row's first entry), not a row
    // an entry. Records of builds under way are copied, a row each;
    // `archive_zip_records` is read no more, and is dropped by a later
    // contract step.
    name: "archive_zip_chunks",
    sql: `
      CREATE TABLE archive_zip_chunks (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        records TEXT NOT NULL CHECK (json_valid(records)),
        PRIMARY KEY (run_id, seq)
      ) STRICT;
      INSERT INTO archive_zip_chunks (run_id, seq, records)
        SELECT run_id, seq, json_array(json(record)) FROM archive_zip_records;
    `,
  },
  {
    version: 43,
    // A merge reads each reviewer's latest reviews (code owners tell a
    // person's agents apart), not each root's: seeks by reviewer.
    // `reviews_standing` and `reviews_standing_head` are read no more and
    // are dropped by a later contract step.
    name: "reviews_by_reviewer",
    sql: `
      CREATE INDEX reviews_by_reviewer
        ON reviews (pr_number, reviewer_id, by_agent, state, review_id)
        WHERE dismissed_at IS NULL;
      CREATE INDEX reviews_by_reviewer_head
        ON reviews (pr_number, reviewer_id, by_agent, commit_sha, state, review_id)
        WHERE dismissed_at IS NULL;
    `,
  },
  {
    version: 44,
    // Code owners asked to review. `code_owner_request_jobs`: the pull
    // requests whose owners are to be asked (a newer request bumps `seq`),
    // each with its pass's partial work (`state`, JSON: where it is in the
    // rules and what it was read under; none to start from the first rule).
    // `code_owner_asked`: who was asked once for its ownership on each pull
    // request (never again there). `code_owner_waiting`: pull requests with
    // owners left to ask, for room (places, members) or until their
    // reviewers are fewer.
    name: "code_owner_requests",
    sql: `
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
    `,
  },
  {
    version: 45,
    // Where in the repository's events an issue was deleted: the epoch and
    // sequence of its deletion's event, so a read model knows once an export
    // has covered it. Tombstones from before carry none.
    name: "issue_tombstone_positions",
    sql: `
      ALTER TABLE issue_tombstones ADD COLUMN deleted_epoch INTEGER;
      ALTER TABLE issue_tombstones ADD COLUMN deleted_seq INTEGER;
    `,
  },
  {
    version: 46,
    // Watching: each principal's level for the repository (`participating`,
    // the default, `watching` or `ignoring`), with the command that set it
    // (`epoch_gen`, `revision`: the order the directory's copy keeps); the
    // index reads the watchers in a fixed order without sorting. Thread
    // subscriptions: each principal's preference for one conversation, keyed
    // by the conversation's identity (`conversation_id`, set when it is
    // created; one created before is `legacy:<number>:<created_at>`), so a
    // number a restore gives to a new conversation takes none of them; the
    // indexes read a thread's subscribers in a fixed order and a principal's
    // preferences of a kind. Each principal's command versions per kind
    // (`preference_versions`), the order thread commands take; deleted
    // conversations whose preferences, more than their caps after a
    // restore, are still being deleted (`thread_forgets`). And a
    // restored repository's recovery of its preferences from the
    // directory's copies, per group (no row: ready).
    name: "watchers",
    sql: `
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
    `,
  },
  {
    version: 47,
    // Every file path of a tree (`path_lists`, by the tree and the limits it
    // was listed under), kept to save walking it again and never needed for
    // an answer: built in slices for the default branch's tip, one segment
    // row a slice, each holding its paths' raw bytes with a NUL between them.
    // `cursor` is the server's own position in the walk (null once finished);
    // a build's `epoch_gen` fences it from a restore.
    name: "path_lists",
    sql: `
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
    `,
  },
  {
    version: 48,
    // Releases. A draft has no git state; a published release holds the tag's
    // object and the commit it peeled to, which keep those objects through
    // collection and detach. `tag_name` is unique across drafts and published
    // ones. Ids aren't reused within one restore line; a restore can reissue one.
    name: "releases",
    sql: `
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
    `,
  },
  {
    version: 49,
    // Release assets. An asset row names its object (`object_id`, under
    // `release-assets/<repo>/<object_id>` in R2) and its bytes; an object
    // replaced or deleted is retained for 30 days, past any restore fence
    // (`retain_until`), unless an early purge covers it. `asset_bytes` is
    // the sum over assets and retained objects, kept in the transaction that
    // changes them. `usage_seq` numbers the totals stated to the account,
    // `told_seq` the newest it took. An upload session holds its multipart
    // upload; it is `completing` from the first completion to its outcome,
    // and `settle_after` is when an R2 completion it sent can no longer land.
    name: "release_assets",
    sql: `
      CREATE TABLE release_asset_counters (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        asset_bytes INTEGER NOT NULL CHECK (asset_bytes >= 0),
        usage_seq INTEGER NOT NULL,
        told_seq INTEGER NOT NULL,
        retain_until INTEGER,
        early_purge_at INTEGER
      ) STRICT;
      INSERT INTO release_asset_counters VALUES (1, 0, 0, 0, NULL, NULL);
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
    `,
  },
  {
    version: 50,
    // Blame runs: one row a run, shared by everyone blaming one file at one
    // commit, pointing at its latest checkpoint in R2. The attempt mark
    // (attempt_generation, attempts) is written before a slice works and
    // cleared when it ends, so a slice that dies leaves it behind. A run is
    // 'initializing' until its starting text is read, and 'lost' once its
    // slices kept dying: kept until it expires, so it isn't started again.
    name: "blame_runs",
    sql: `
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
    `,
  },
  {
    version: 51,
    // Commit statuses and check summaries. Statuses are kept as posted, newest
    // last. A summary is one publisher's current state of one named check on
    // one commit (a principal for statuses, 'ci' for Fyrden's runs), names
    // compared folded; `settled` keeps the last outcome while a re-run is
    // pending, with the attempt and actor it came from. A check attempt is
    // recorded once per caller key, so a retried start is answered, not
    // repeated. `pull_checks` holds an open pull request's failing checks
    // while it has any, and who was told of them.
    name: "commit_statuses",
    sql: `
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
        updated_at INTEGER NOT NULL,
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
    `,
  },
  {
    version: 52,
    // Fyrden's CI runs of this repository, recorded before each run object
    // exists, so erasing the repository finds and erases every run.
    name: "ci_runs",
    sql: `
      CREATE TABLE ci_runs (
        run_id TEXT PRIMARY KEY,
        sha TEXT NOT NULL,
        workflow_path TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    version: 53,
    // Concurrency groups of Fyrden's runs. A group has at most one owner and
    // one pending requester; every request's answer is kept as a receipt and
    // repeated to later asks. Owners of one run share that run's lease; a
    // generation from one sequence fences each change of owner. Signals are
    // hints owed to run objects, each retried with its own backoff.
    name: "concurrency_groups",
    sql: `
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
    `,
  },
  {
    version: 54,
    // CI triggers. `ci_events` is the inbox: one row per change that may
    // start runs, written in the change's transaction (`key` unique, so a
    // retried change records it once), with what the change knew (`facts`)
    // and what the trigger resolved once before its first run (`resolved`:
    // names and commits), its progress over the workflow files (`pass`,
    // `file`), its retry deadline (`next_at`, `attempts`), the faults that
    // involved no storage read (`faults`), and why it ended without runs
    // (`outcome`).
    // `ci_event_runs` holds the run id and number allocated per event,
    // trigger kind and workflow path before the run is started, and
    // `ci_run_specs` its spec (without the workflow source, which is kept
    // beside it) until the run's start is confirmed. Run numbers
    // count per workflow path. `ci_trigger_cache` keeps each workflow
    // blob's `on:` as read. `ci_schedules` holds the cron entries of the
    // default branch's workflows (`ci_schedule_state`: the inbox event whose
    // refresh they last took, so an older one never overwrites a newer
    // one, and whether CI was seen off since they were armed;
    // `ci_schedule_fires`: each workflow's last fire, which outlives its
    // entries), and `ci_approvals` the approval of runs
    // that wait for one: its source event (newer events supersede older
    // ones), its binding (null for a row the run settled before the
    // trigger recorded its creation), its state and whether the run object
    // still has to be told of it (`delivered` 0); `ci_approval_holders`
    // who holds a pull request's approval item open, and `ci_approval_feed`
    // the items to tell once the ACL can be read again. The partial index finds
    // an author's merged pull requests.
    name: "ci_triggers",
    sql: `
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
    `,
  },
  {
    version: 55,
    // What lists runs: each run's state as it reported it, so a list asks no run. `state_seq`
    // orders the states (`runStateSeq`), 0 for a run not reported yet, which no list shows;
    // `status` is the run's phase, `completed_at` its attempt's end, and `summary` what is only
    // shown. `ci_runs_active` holds the reported runs not completed.
    name: "ci_run_states",
    sql: `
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
    `,
  },
  {
    version: 56,
    // Null, as every row from before this version: webhooks count as told up to its `state_seq`.
    name: "ci_runs_told",
    sql: `
      ALTER TABLE ci_runs ADD COLUMN told TEXT CHECK (told IS NULL OR json_valid(told));
    `,
  },
  {
    version: 57,
    // Why a check of Fyrden's runs ended as it did (`{title, summary}`), null for none: every row
    // from before this version, and each new attempt until its run says.
    name: "check_output",
    sql: `
      ALTER TABLE check_summaries ADD COLUMN output TEXT CHECK (output IS NULL OR json_valid(output));
    `,
  },
  {
    version: 58,
    // The days a run is kept after its latest attempt completed, as its run object reports
    // them (fixed for the run); null for a run from before: the deployment's value.
    name: "ci_run_retention",
    sql: `
      ALTER TABLE ci_runs ADD COLUMN retention_days INTEGER
        CHECK (retention_days IS NULL OR retention_days BETWEEN 7 AND 400);
    `,
  },
  {
    version: 59,
    // When a commit's checks and statuses expire (src/do/repo/check-expiry.ts):
    // its latest activity (`anchor_at`, null once expired with no new facts) and
    // the days that activity is kept; how many open pull requests have it as
    // their head, since when (`open_since`), and whether it came back to an
    // open head (`returned`); whether a run with an incomplete latest attempt
    // holds it (`held`, asked again from `held_check_at`); and its generation:
    // facts of an older one are expired, deleted a page at a time. The account's
    // retention values ride the ACL snapshot (`acl_snapshot.ci_retention`). An
    // object with facts queues their backfill in the same step, so the upgrade
    // time is the job's.
    name: "check_expiry",
    sql: `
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
    `,
  },
  {
    version: 60,
    // The detach this repository accepted (src/network/detach.ts): the
    // operation, the network it leaves and the one it moves to, and when it
    // was resolved (null while it is under way, whatever its job's state).
    // `detach_fence`: per network left, the highest start sequence it
    // accepted or refused; a start at or below it is refused.
    name: "detach_intent",
    sql: `
      CREATE TABLE detach_intent (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        operation_id TEXT NOT NULL,
        old_network_id TEXT NOT NULL,
        new_network_id TEXT NOT NULL,
        begun_at INTEGER NOT NULL,
        resolved_at INTEGER
      ) STRICT;
      CREATE TABLE detach_fence (
        network_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    version: 61,
    // Each export of the repository (src/do/repo/export-holds.ts): its write
    // fence's and asset hold's bounds, and when it was sealed (its cutoff),
    // released or cancelled (a deletion cancels a sealed one too; a refused
    // begin is kept cancelled). A fence stands while none of the three is set
    // and its bound has not passed; a hold while it was neither released nor
    // cancelled and its bound has not passed. The token of the directory
    // marker its begin set: a seal or renewal holds only while that marker does.
    name: "export_holds",
    sql: `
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
    `,
  },
  {
    version: 62,
    // The detach's run (src/network/detach.ts), written with the intent
    // before any of its scratch objects: every round of the detach writes
    // under it, and its cleanup and the repository's erase delete it even
    // without the job's cursor. When its swap committed (in the swap's
    // transaction): a start from the start then only sends the
    // notification.
    name: "detach_intent_run",
    sql: `
      ALTER TABLE detach_intent ADD COLUMN run_id TEXT;
      ALTER TABLE detach_intent ADD COLUMN swapped_at INTEGER;
    `,
  },
  {
    version: 63,
    // A land's head-branch rebase keeps its new objects in merge_saga_objects
    // under its own id (`stack:` first), never a merge saga's.
    name: "stack_lands",
    sql: `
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
      CREATE INDEX stack_lands_state ON stack_lands (state, created_at);
      CREATE TABLE stack_land_pulls (
        pr_number INTEGER NOT NULL,
        land_id TEXT NOT NULL,
        head_version INTEGER,
        PRIMARY KEY (pr_number, land_id)
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    version: 64,
    // How many times the repository's visibility changed (src/do/repo/events.ts): the directory
    // takes a visibility only with a higher count, so a late copy never replaces a newer one.
    name: "visibility_gen",
    sql: `
      ALTER TABLE repo_meta ADD COLUMN visibility_gen INTEGER NOT NULL DEFAULT 0;
    `,
  },
];
