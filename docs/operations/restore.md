# Restoring Fyrden

This page says what an operator can restore today, how, and what is not
built yet. Steps marked **not built yet** describe what the design needs.
No command does them today, and nothing on this page should be run as if
one did.

The short version:

| Store | What the platform keeps | What Fyrden supports today |
|---|---|---|
| `fyrden-org` (D1, the read model) | Time Travel | Start the CLI's `read-model recover` first and let it reach `awaiting_restore`. Then restore with Time Travel and run the command again to finish, as [backup.md](backup.md#recovering-after-a-restore) describes. Restoring first rolls back delivery and spending rows before the recovery has preserved them. Importing an export is not built yet |
| `fyrden-directory` (D1) | Time Travel | Nothing. Do not restore it (see [the directory](#the-directory-is-never-restored-with-an-object)) |
| Durable Objects (the system of record: repositories, accounts, feeds, networks, runs) | Point-in-time recovery, per object | **Not built yet.** No Fyrden code calls the recovery API, so an operator cannot restore an object. For a repository, the steps around a restore have operations: advancing its generation, holding its fork networks' collections, and verifying its packs afterwards ([the sequence](#the-restore-sequence-for-a-repository)) |
| R2 buckets | Nothing Fyrden relies on | Fyrden keeps replaced packs and assets for 30 days. Some deletions are final (see [the buckets](#what-the-buckets-keep-and-what-is-gone-for-good)) |
| Worker secrets | Wrangler and the dashboard never show a secret's value | Keep your own copies ([deployment secrets](#deployment-secrets)) |

## Platform facts

Fetched from developers.cloudflare.com on 2026-12-04:

- **Durable Object point-in-time recovery** restores a SQLite-backed
  object's whole database (its SQL tables and its key-value data) to any
  point in the past 30 days. It is an API the object calls on its own
  storage: `getBookmarkForTime`, then `onNextSessionRestoreBookmark`, then
  `ctx.abort()` to restart it. `onNextSessionRestoreBookmark` returns a
  bookmark that undoes the restore. It does not work in local development
  (verified: [SQLite storage API, PITR](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api)).
  All eight of Fyrden's classes are SQLite-backed (`new_sqlite_classes` in
  `apps/api/wrangler.jsonc`).
  - It is available on Workers Free and Paid. SQLite-backed namespaces
    support point-in-time recovery, and both plans have SQLite-backed
    objects (verified:
    [storage backends](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/#storage-backends)).
    Not yet observed on a live Fyrden deployment.
  - Whether a bookmark still restores an object after
    `ctx.storage.deleteAll()`: **not documented**.
- **D1 Time Travel** restores a database to any minute in the last 7 days
  on Workers Free and 30 days on Workers Paid. It is always on, costs
  nothing extra, and restores in place: it overwrites the database,
  cancels queries in flight, and prints a bookmark that undoes it. It
  cannot copy a point in time into a new database. A database takes at
  most 10 restores per 10 minutes (verified:
  [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/),
  [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)).

## How a restored object is adopted

Each repository and each account has a *restore generation*: a counter in
the directory (`source_epochs.epoch_gen`, keyed by the repository's or the
account's id). The object keeps the generation it last took. Events,
ACL versions and feed versions are ordered by it, so consumers can
tell a restored object's new history from the history it replaced.

`RepoDO`, `OrgDO` and `UserDO` read the directory's generation from its
primary once per instance. Each reads it in its alarm and in the
methods that check it before they run. In `RepoDO`, for example, the
methods wrapped in its measured invocation check it, and so do those
that call `#epochFirst()`, such as `networkSnapshot()` and
`condemnShared()`. In `OrgDO` the guarded methods include its ACL
snapshots, reader confirmations and changes. Not every entry point is
guarded. Some production calls work on stored state without the check,
among them `RepoDO`'s `details()`, `invalidateAcl()` and `hasBranch()`,
and `OrgDO.accountRole`, which authorization calls. `invalidateAcl()`
can change the stored ACL state, not only read it. What the check
decides:

- **Directory's generation higher than the object's:** the object takes
  it and runs its restore steps (listed per class below).
- **Equal or lower:** nothing happens. The instance does not ask again
  until it restarts.
- **The directory can't be read:** the call fails, and an alarm sets itself
  to try again later.

Two consequences an operator must know:

1. **A restore without a higher generation adopts nothing.** The restored
   object reuses generations and versions its consumers have already
   seen, and they drop or misorder its changes. Fyrden allocates a
   generation when it creates a repository, a fork or an account
   (`allocateEpoch`). After a restore, an instance administrator advances
   a repository's generation with
   `POST /api/admin/repos/{repo_id}/restore/generation` (step 4 of
   [the sequence](#the-restore-sequence-for-a-repository)). Advancing an
   account's or a feed's generation is **not built yet**.
2. **The generation must be higher before the restored object's first
   call.** A restored object starts as a new instance. Once that instance
   has checked, a later increase goes unseen until it restarts. An
   unguarded entry point answers from restored state even before the
   check. A restore procedure must therefore keep the object quiet (no
   RPC and no alarm) until it has taken the new generation.

## Each Durable Object class

| Class | What it holds | How a restore is adopted | What you can do today |
|---|---|---|---|
| `RepoDO`, one per repository | Refs, the pack registry and leases, issues, pull requests, reviews, releases and their asset rows, watchers, the event outbox, maintenance jobs | Its generation, by repository id. On a higher one, in one transaction, it takes the directory's owner, name and any transfer under way, emits `repo.updated`, and keeps retained asset objects 30 more days (the restore fence). A repository deleted since is frozen instead, and its deletion starts again from the beginning. Otherwise it also queues the network reclaim (see [the sequence](#the-restore-sequence-for-a-repository)), takes watchers and thread preferences back from the directory's copies, checks code owners again, and cleans up an older generation's digests | No command restores it. Advancing its generation, holding its networks' collections and verifying its packs have operations ([the sequence](#the-restore-sequence-for-a-repository)) |
| `OrgDO`, one per account (organization or user namespace) | Members, teams, collaborators, the ACL version, quotas, the account's CI data keys, encrypted secrets and variables | Its generation, by account id. On a higher one it restarts the reconciliation that forgets principals deleted since the backup, from the beginning. ACL versions then count from the new generation | Nothing |
| `UserDO`, one per principal | The activity feed, inbox, live sockets | It reads a generation under `feed:<principal id>`, but no code ever writes that row, so a restored feed has no higher generation to take and its cursors do not expire. **Not built yet.** A feed restored from before its principal was deleted does retire itself: it reads the principal's lifecycle from the directory | Nothing |
| `NetworkDO`, one per fork network | Members, the shared packs, which members claim them, condemned packs and pending deletions, and the restore holds on its collection | It has no generation and no adoption step. A restored network would name packs it has already deleted and claims members gave up since. Its collection (`apps/api/src/network/gc.ts`) asks every member it records for the shared packs its view holds, renews those claims, and releases claims no member renewed. Refreshing the claims needs a fresh mark started after the restore. A collection in progress at the bookmark resumes from its saved cursor instead: its mark skips the members it had already marked, and a resumed sweep marks none, so finishing it does not refresh them. A fork made after the bookmark may be missing from the members the restored network records. Collection reschedules itself daily only while the network records more than one member. A network that records one member schedules no further collection on its own, so its claims stay stale. The bytes of packs it already deleted do not come back. A dedicated adoption for a restored network is **not built yet** | Hold its collection and deletions while one of its members is restored, read where they stand, and lift the hold (steps 2 and 7 of [the sequence](#the-restore-sequence-for-a-repository)). Lifting the last hold starts a fresh collection at once, which asks every member again, in a network of one member too. Nothing restores the network object itself |
| `RunDO`, one per CI run | Attempts, jobs, their checks, log and artifact records | No generation of its own. It records the repository's generation, and when its repository answers with a higher one it sends its checks again. A restore of the run object itself goes unseen. **Not built yet** | Nothing |
| `ConcurrencyDO`, one per repository | CI concurrency groups: which runs hold or wait for them | Kept outside the repository's restore history on purpose: restoring the repository does not move it. A restore of it goes unseen | Nothing |
| `DeletionDO`, one per user deletion | Only its alarm. The job's state is in the directory | Nothing to restore | Nothing needed |
| `MaintenanceDO`, one | Each budget scope's last cost alert (month, threshold, budget). It runs the five-minute maintenance and the hourly budget check | Nothing to restore. Older or lost state only lets a threshold already alerted this month alert once more | Nothing needed |

## The directory is never restored with an object

`fyrden-directory` holds the generation counter because it is never
restored together with an object (`apps/api/src/events/epochs.ts`). The
adoption check is "the directory's generation is higher than the one the
object kept" (`apps/api/src/do/repo/events.ts`). Roll the directory back
and the counter falls to or below what objects already hold:

- A restored object finds nothing higher and adopts nothing.
- The next allocation repeats a generation consumers have already seen.
- Repositories and accounts created after the bookmark lose their
  directory rows, generation included, while their objects remain.

The directory also holds the read model's restore floor and restore token
([backup.md](backup.md)), repository names, tokens, deletion jobs and the
daily allowance ledgers. A Time Travel restore of it rolls all of those
back too. Fyrden has no recovery for a restored directory. **Not built
yet.**

## What the buckets keep, and what is gone for good

Nothing in Fyrden brings back an R2 object once it has deleted it.

| Bucket | What it holds | How long Fyrden keeps what it deletes |
|---|---|---|
| `fyrden-git` | Packs | A repository's own pack is deleted no sooner than 30 days after it was superseded or condemned, and only while no lease holds it (`packages/adapters-cloudflare/src/git/pack-retire.ts`). A fork network's shared pack is deleted once every member has acknowledged it, the leases members reported have expired, and 30 days have passed. Claims are checked again just before the deletion fence goes up, and a claim found then keeps the pack (`apps/api/src/network/runtime.ts`, `apps/api/src/network/deletion.ts`). Both periods are fixed. The 30 days match point-in-time recovery's window, but they do not promise that every pack a bookmark names still exists. A pack already condemned at the bookmark may be gone, and an erased repository's packs are gone. Check the bytes before reopening |
| `fyrden-assets` | Release assets, audit archives, the read model's recovery files | A replaced or deleted asset's object is kept 30 days. A repository that takes a higher generation keeps every retained object at least 30 days past that moment |
| `fyrden-ci` | Job log chunks and artifacts | Log chunks until the run is erased at the end of its retention ([limits.md](limits.md#ci-run-retention)). An artifact past its expiry can no longer be downloaded, though the REST reads still show it (`expired: true`). Its bytes stay until a principal deletes it, a new upload of the same name in its attempt reclaims it, or its run is retired ([limits.md](limits.md#ci-artifacts), `apps/api/src/do/run/artifacts.ts`) |
| `fyrden-search` | Nothing yet: the API binds it but writes nothing to it | Nothing to keep |

Fyrden has no issue or comment attachments yet, so there is nothing of
theirs to keep.

These deletions are final. A restore to a state that names one of these
objects finds it missing:

- **An early asset purge.** `POST …/releases/retained/purge` marks every
  object retained before it for deletion and overrides the restore fence
  (`purgeEarly` and `#dueClause` in
  `apps/api/src/do/repo/release-assets.ts`). The repository's
  `release_assets` job deletes the bytes afterwards, not the request
  itself. Once they are deleted, a restored release that names one
  answers 404 `asset_missing`.
- **A retained asset past its 30 days** and past the restore fence.
- **A shared pack past the network's deletion fence.** When a restored
  repository claims it again, the network answers it as gone and the
  repository logs `a restored repository names packs its network has
  deleted` (error), and the reconciliation reports it (`network_deleted`
  or `deletion_fenced`). Its bytes do not come back.
- **A repository's own pack past its 30 days.** A pack already
  superseded or condemned at the bookmark may have been deleted since.
  The [repack drill](#a-restore-to-the-oldest-bookmark-across-a-repack)
  checks the case that matters.
- **CI log chunks** of an erased run, deleted by prefix 10 minutes after
  the run erases itself.
- **An artifact deleted** by a principal, reclaimed by a same-name
  upload after it expired, or deleted with its retired run. Expiry alone
  deletes nothing.
- **A deleted repository's erasure.** It deletes the repository's own
  packs, asset objects and blame checkpoints, then all of its object's
  storage. Whether point-in-time recovery can bring back an object after
  that is not documented (see [platform facts](#platform-facts)). Its R2
  bytes are gone either way.

## Deployment secrets

A secret's value is not visible in Wrangler or the Cloudflare dashboard
after you set it (verified:
[Secrets](https://developers.cloudflare.com/workers/configuration/secrets/),
fetched 2026-12-04), and nothing restores one. `fyrden-api` needs five
([limits.md](limits.md), `secrets.required` in `apps/api/wrangler.jsonc`).
`fyrden deploy` makes each one once when it is missing. It prints a
`BOOTSTRAP_SECRET` it made once, and never shows the others. To be able
to keep a copy of a key, make the value yourself and set it with
`wrangler secret put` before `fyrden deploy` makes one. Once
`CI_SECRETS_KEY` or `WEBHOOKS_KEY` is in use, never set it directly: that
replaces the key that opens what it sealed, and webhook deliveries or CI
secrets stop opening. Replace a live key with
[rotating the key](ci-secrets.md#rotating-the-key) for CI or
[rotating the key](webhooks.md#rotating-the-key) for webhooks (both make
the new key yourself, so you can keep it), and set one directly only to
recover from a lost key, as those pages describe.

| Secret | What a restored object needs it for |
|---|---|
| `CI_SECRETS_KEY` | Opens each account's CI data key, stored in `OrgDO` ([ci-secrets.md](ci-secrets.md)) |
| `WEBHOOKS_KEY` | Opens webhook signing secrets sealed in `RepoDO`. Keys you rotated away from go in `WEBHOOKS_KEYS_RETIRED` so a restored repository's secrets still open ([webhooks.md](webhooks.md)) |
| `SIGNING_KEY` | Signs the commits the server makes. `SIGNING_KEYS_RETIRED` holds the SSH **public** key lines (`ssh-ed25519 …`) of replaced keys, so commits they signed still verify. Never put a private seed there |
| `EMAIL_KEY` | Signs unsubscribe links. Nothing stored depends on it |
| `BOOTSTRAP_SECRET` | The first-run setup. Nothing stored depends on it |

A `CI_SECRETS_KEY` or `WEBHOOKS_KEY` that `fyrden deploy` made and never
showed cannot be put back in a retired list. An object restored to before
a rotation of such a key cannot open what that key sealed until those
secrets are set again. `SIGNING_KEY` differs: its public line is
published (`GET /api/meta/signing-keys`). Save that line before you
rotate the signing key, and add it to `SIGNING_KEYS_RETIRED` after.

[ci-secrets.md](ci-secrets.md) is the procedure for `CI_SECRETS_KEY`.
Restoring changes none of its rules. Remove a retired master key from
`CI_SECRETS_KEYS_RETIRED` only when both hold:

- a whole rewrap sweep started after the rotation's cutoff (step 5 of
  [rotating the key](ci-secrets.md#rotating-the-key)) adds up to
  `remaining` 0 and `unreadable` 0 over **all** its calls (one call's
  counts cover only the accounts it visited, so a last page of zeros
  proves nothing), **and**
- at least 30 days have passed since that sweep's last call answered.
  Every data key that left the old key did so before then, and
  point-in-time recovery can bring back an account's storage as it was up
  to 30 days earlier, with its data key still encrypted under the old key.
  Counting from the cutoff is not enough: an account the sweep encrypts
  again on day 31 after the cutoff can be restored, on day 35, to a
  bookmark from day 20. Note the time of the sweep's last call.

Meeting one is not enough.

A restore of an account to before a
[data key replacement](ci-secrets.md#a-compromised-account-data-key)
brings the retired data key back. After such a restore, replace it again
with a new `Idempotency-Key` (or none), and check with the status call.
Repeating the original request with the same token and key replays its
saved answer and replaces nothing, until the key expires 24 hours after
the original request started.

## When Free's daily write quota runs out

On Workers Free the account's daily quotas reset at 00:00 UTC:

- Durable Objects: 100,000 rows written and 5 million rows read a day.
  Past a limit, further operations of that type fail
  ([Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), fetched 2026-12-04).
- D1: 100,000 rows written and 5 million rows read a day. Once the
  account hits either daily limit, reads or writes, queries against D1
  fail with an error until the reset, reads included
  ([D1 pricing FAQ](https://developers.cloudflare.com/d1/platform/pricing/#frequently-asked-questions), fetched 2026-12-04).
  Not yet observed on a live Fyrden deployment.

What fails and what keeps working ([limits.md](limits.md), its "Free
capacity" row):

- Every statement that writes to a Durable Object fails until midnight
  UTC, and with it every change: comments, pushes, merges.
- Reads that write nothing keep working. These reads write, so they fail
  too: clone and fetch (each takes read leases), authorization once a
  repository's ACL snapshot is due for a refresh, feed reads that find
  deleted items to forget, and a pull request's files on first view.
- The account's quotas are shared by everything: Durable Object rows
  written and requests, D1 rows written, queue operations. Once D1's rows
  written are spent, every write to the directory and the read model fails
  until midnight UTC as well ([limits.md](limits.md#discretionary-work)).
  By D1's FAQ, its reads fail then too.
- An object instance that has not yet read its restore generation reads
  the directory first. Once D1 refuses queries, that read fails, so the
  object's guarded calls fail and its alarms try again later.
- Watched activity takes only its daily allowance
  (`FYRDEN_DISCRETIONARY_DAILY`), and CI its own (`FYRDEN_CI_DAILY`), so
  each leaves the rest of the day's quota for other work.

What to do:

1. Wait for 00:00 UTC, or move the account to Workers Paid. D1's pricing
   page says Paid removes its limits, typically within minutes.
2. Do not start a read-model export, recovery or handshake while a quota
   is spent: each one writes.
3. If a day runs out often, lower the discretionary and CI allowances,
   or move to Paid.

## The restore sequence for a repository

This is the sequence the design calls for, with what exists today. You
cannot run it end to end: steps 1 and 3 have no command. No drill has run
the steps that do. Every operation below is for instance administrators,
and takes the repository's id (`rep_…`), never its name.

Advance a generation (step 4) only once the release that brings these
operations runs on every instance: a deployment takes time to reach
every location (see
[deployment still spreading](upgrades.md#deployment-still-spreading)).
An object running older code takes a generation without recording it on
its reclaim job. That job can never pass the check in step 6.

Before step 1, drain or cancel the repository's exports in flight: let
each finish and be released, or release it. A restored object keeps only
the export holds its bookmark has (`export_holds`), and on adoption it
cancels every export the restored state does not show as sealed. So an
export sealed after the bookmark, or begun after it, loses its fence and
its asset hold, and the purge may then delete release asset objects it is
still copying. A copy in flight across a restore must be restarted from a
new export. Nothing calls the export methods outside tests yet.

1. **Quiesce the repository.** **Not built yet.** No command freezes one
   repository for a restore, and it has to stop every RPC and alarm (see
   [how a restored object is adopted](#how-a-restored-object-is-adopted)).
   The read model's pause ([backup.md](backup.md)) holds back only the
   read model's writers.
2. **Hold network GC in every affected fork network**, before the
   restore: `POST /api/admin/repos/{repo_id}/restore/network-gc/pause`.
   It places a hold in each network recorded by the repository's object
   (its `networks` table and the networks its packs are stored under),
   the directory's network and any networks you name in `network_ids`.
   **Before an undo**, pass `{"network_ids": [...]}` with the complete
   list saved before the original restore. Stop if that list is missing.
   A rollback can remove a network from the object's records even though
   the undo bookmark still needs it. `complete` covers only the networks
   named or discovered in this call. The reclaim in step 5 asks every
   network the restored registry stores packs under, so a repository
   that has since detached still affects its old and current networks.
   - While any hold stands in a network, its two jobs start no new work:
     `network_gc`, the collection, and `network_delete`, which asks
     members to acknowledge condemned packs and then deletes their bytes
     (`apps/api/src/network/deletion.ts`). Neither makes a new call to a
     member or a new delete call to the bucket. Queued deletions keep
     their place. A deletion already past its fence waits too.
   - A hold cannot recall a delete call already sent: a sweep or deletion
     call to the bucket that was in flight when the hold landed can still
     complete. `settled` (below) tells you when the calls this network
     object's instance had already sent are done.
   - Holds are per repository: restoring two members of one network
     places two holds, and the network stays held until both are lifted.
     Holding again changes nothing.
   - Placing a hold drops a collection in progress and lifts its fence, so
     forks, pull request shares, detaches and claims go on meanwhile. A
     slice that was waiting on a member or on the bucket stops before it
     records the answer, decides, fences or deletes anything. That holds
     even if the hold was lifted again while the slice waited: the answer
     is dropped and the member asked again.
   - The answer counts, for each network, its pending deletions
     (`deletions.count`) and those past their deletion fence
     (`deletions.fenced_count`): their bytes are being deleted, and the
     hold cannot save them. It lists no pack ids, so that it always fits
     an idempotent replay. Read the ids with the network's status below:
     `deletions.fenced` and `deletions.pending`, each stopping at 200
     (`truncated`). Pending deletions stay, and the reclaim in step 5 can
     save them.
   - Each network answers on its own: `ok` with a summary of its status,
     or an error.
     A network whose object could not be asked (`retryable`) does not
     stop the others. `discovered` is false when the repository's object
     could not report its networks. In that case the call only asks the
     directory's network and those you named. Retry until `complete` is
     true. The answer is 200 even when it is incomplete, and the
     operation stores it under its `Idempotency-Key`: a retry with the
     same key replays that answer and asks no network. Retry with a fresh
     key, or none.
   - One call asks at most 200 networks. A repository whose networks,
     with `network_ids`, number more is refused
     (409 `too_many_networks`) before any network is asked.
   - Save the full list of `network_id` values for step 7. Keep the list
     with the undo bookmark returned by step 3, even after releasing the holds.
   - Before restoring, read each network with
     `GET /api/admin/repos/{repo_id}/restore/networks/{network_id}` until
     `settled` is true: no slice of the network's jobs is running in the
     network object's current instance.
3. **Restore the object** to a bookmark. **Not built yet.** No code calls
   the recovery API.
4. **Advance the repository's restore generation** in the directory,
   before the restored object's first call:
   `POST /api/admin/repos/{repo_id}/restore/generation` with
   `{"expected": <the generation the directory holds now>}`. Keep the
   `epoch_gen` it answers for step 6. It raises the
   generation by one only if it is still `expected`, and writes an audit
   row (`repo.restore_generation.advance`) with it. A refusal
   (409 `generation_changed`) names the current generation in its detail.
   It never calls the repository's object. A deleted repository's
   generation advances too, and the restored object then starts its
   deletion again from the beginning. An instance that has already
   checked the generation does not see the new one until it restarts.
5. **Reconcile the restored pack view and claims with the network.**
   Once the repository takes the higher generation, it queues the
   `network_reclaim` job (`apps/api/src/network/reclaim.ts`). Network by
   network, it claims every pack its restored rows name. The network drops
   pending deletions of those packs, reprieves condemned ones, and claims
   them at a sequence newer than any release the repository recorded
   before its restore. A network that can't be reached is asked again,
   backing off up to an hour. A network's hold does not stop it. Packs the
   network answers as gone are logged, and the restored view still names
   them. Nothing repairs them: step 6 reports them.
6. **Verify the reclaim:**
   `GET /api/admin/repos/{repo_id}/restore/reconciliation?expected_epoch=<epoch_gen>`,
   passing the generation step 4 answered. It checks a
   page of the packs the restored view holds, in pack id order, from live
   state, and reports the reclaim job (`reclaim`: its state, attempts and
   failures; null when the repository never took a restore generation).
   Each page counts against the [expensive rate limit](limits.md#request-rates).
   On a 429, wait for the interval in `Retry-After` and retry the same page.
   Each pack lists its problems:
   - `pack_missing`, `idx_missing`: its bytes, or its index, are not in
     `fyrden-git`.
   - `network_deleted`: the network deleted its bytes.
   - `deletion_pending`: the network is to delete it. A claim still saves
     it.
   - `deletion_fenced`: the network is deleting it, past its fence.
     Nothing saves it.
   - `not_claimed`: the network knows the pack and the repository does not
     claim it.
   - `not_member`: the network knows the pack and does not count the
     repository among its members. A claim of a repository that is no
     member is never renewed or asked about.
   - `borrowed_unknown`: the repository borrows the pack and its network
     does not know it. A pack the repository wrote itself need not be
     known: it is not shared.
   - `network_unavailable`: the network could not be asked.

   A page is `verified` only when the repository's object runs at
   `expected_epoch` and is not being deleted, the reclaim job queued for
   that generation is done, and every pack on it has no problem.
   `unverified` says why not:
   - `epoch_mismatch`: the object has not taken that generation.
   - `repository_deleted`: the directory marks the repository deleted or
     being deleted, or its object is frozen for deletion. Before reporting
     success the API rechecks the directory after the object's network
     and bucket calls. During erase the object returns an empty,
     unverified page with `epoch_gen` zero because it cannot read its
     identity. A restored repository the directory had deleted, or was
     deleting, is reopened
     into its deletion, which starts again from the beginning. Its packs
     are not claimed again, and it never verifies.
   - `reclaim_unfinished`: the reclaim job queued for `expected_epoch`
     has not finished. A bookmark can carry an earlier restore's finished
     reclaim; `reclaim.epoch_gen` names the generation a job was queued
     for, and only one queued for `expected_epoch` counts.
   - `pack_problems`: a pack on the page has a problem.

   A page showing `reclaim.state` `done` with `reclaim.epoch_gen` null
   comes from a job queued by older code, which recorded no generation:
   it never verifies. **Stop and keep the holds in place.** Fyrden has
   no operator command to restart an instance that already checked its
   generation. Advancing the generation again and polling cannot force a
   fresh check. Recovery is unavailable until an operator can ensure a
   new instance takes the generation and queues a reclaim for it.

   Call again with `after` set to `next` until `next` is
   null. The repository is verified only if every page was.
7. **Lift the holds**, only after step 6 passes:
   `POST /api/admin/repos/{repo_id}/restore/network-gc/resume` with
   `{"network_ids": [...]}`, the list step 2 answered. It lifts the
   repository's hold in those networks, in every network the restored
   object records, and in the one the directory names. The restored
   object may record fewer networks than were held, so pass the list. If
   the restored object cannot say which networks it was in, the
   networks you name and the directory's are still lifted, and
   `discovered` is false. `complete` is then false even when every
   network you named answered `ok` and its hold is lifted: check each
   network's outcome. As with the hold, each network answers on its own;
   unless `complete` is true, call it again with a fresh
   `Idempotency-Key` (or none), since the same key replays the answer.
   Lifting the last hold of a network starts a fresh collection there at
   once, which asks every member for its view and renews its claims, and
   runs the pending deletions. Lifting a hold that is not held changes
   nothing. Reopening reads and writes is **not built yet**, since step 1
   is not.

The read model orders each row by (generation, version), and once it has
seen a repository's events of a higher generation it refuses older ones.
A rebuild of one repository's read-model rows exists in code
(`apps/api/src/events/rebuild.ts`) but nothing calls it: rebuilding a
restored repository's rows is **not built yet**. For search,
`POST /api/admin/search/backfill` asks a reconciliation of every active
repository's projections. No drill has checked what it does for a
restored repository.

## Dry-run drill checklist

Run these as a dry run first: read each step and write down what you
expect, then compare with the result once the missing steps exist.
Point-in-time recovery does not work in local development, so a real
drill needs a deployed account used for nothing else (restores are
destructive). The docs say Free supports point-in-time recovery (see
[platform facts](#platform-facts)), but no drill has run on Free.

For each drill, record the bookmark restored to and the bookmark that
undoes it.

### Repeated restores of one repository

- [ ] Restore a repository, advance its generation, make a change, then
      restore and advance again (twice).
- **Expect:** each restore takes a generation higher than every earlier
  one. Events of an older generation are dropped. Feed and watch versions
  are not reused. The `network_reclaim` job and the asset restore fence
  run each time.
- **Needs code:** steps 1 and 3. Step 4 has an operation; no drill has
  run it.

### A network member restored while a shared-pack deletion is pending

- [ ] Fork a repository. Make a pack shared by both unreachable, so the
      network condemns it. Restore one member to before that, while the
      deletion is pending.
- [ ] Before restoring, hold the network (step 2), and confirm with its
      status that it is `settled` and lists the pack in
      `deletions.pending`, not in `deletions.fenced`.
- **Expect:** the network holds the restored member's renewed claim on
  the pack, the pending deletion is gone, and the pack's bytes are
  readable in `fyrden-git`: the reconciliation (step 6) reports no
  problem for it. No gone-pack log line is not proof.
- **Needs code:** steps 1 and 3. Steps 2, 4, 6 and 7 have operations; no
  drill has run them.

### A restore to the oldest bookmark across a repack

- [ ] Push, then take the bookmark: after the push and before the repack.
      Let a repack replace the packs, wait until the bookmark is close to
      30 days old, then restore the repository to it.
- **Expect:** every pack live at the bookmark still exists in
  `fyrden-git` (each was superseded after the bookmark, so its 30 days
  have not passed), and a clone of every restored ref succeeds. Check
  the bytes before reopening. The read model shows the restored state.
- **Needs code:** steps 1 and 3, and the read-model rebuild. Neither is
  built. The reconciliation (step 6) lists the packs the restored view
  holds and checks each one's bytes; no drill has run it.

### A restore across a CI master-key rotation

- [ ] Set a secret, rotate `CI_SECRETS_KEY` following
      [ci-secrets.md](ci-secrets.md) and keep the old key in
      `CI_SECRETS_KEYS_RETIRED`, then restore the account to before the
      rotation.
- **Expect:** the restored data key is encrypted under the old master
  key, which still opens it: a job receives the secret. A whole rewrap
  sweep then encrypts it under the current key and adds up to
  `remaining` 0 and `unreadable` 0.
- **Needs code:** steps 1, 3 and 4 for `OrgDO`. The generation advance
  covers repositories only.

### A restore across an asset deletion

- [ ] Upload a release asset, delete it, then restore the repository to
      before the deletion, without an early purge.
- **Expect:** the restored release serves the asset again, because its
  object was retained.
- [ ] To check the restore fence, use an asset already retained at the
      bookmark: delete it, take the bookmark, and restore to that
      bookmark when the object's 30 days have nearly run out.
- **Expect:** the object outlives its original 30 days. The fence keeps
  it 30 days past the restore (`GET …/releases/retained` shows when the
  next one goes).
- [ ] Repeat the first case with an early purge after the deletion.
      Before restoring, confirm the purge job has deleted the bytes:
      `GET …/releases/retained` no longer counts the object, and it is
      gone from `fyrden-assets`.
- **Expect:** the restored release answers 404 `asset_missing` for it.
  This loss is final.
- **Needs code:** steps 1 and 3.
