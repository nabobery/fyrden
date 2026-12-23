# A blocked detach

A fork leaving its network (detach) copies its reachable history into packs
of its own, then swaps to them. Nothing exposes detach yet: no REST route,
MCP tool or command starts one, and only tests call `NetworkDO.detach`. This
page is for when one runs.

Once the repository accepts the start, the detach only goes forward. Before
its swap, one that cannot go on stops as **blocked**:

- its write freeze is released, so pushes and ref changes work as before;
- the repository still counts as detaching: no fork of it is created, and
  its network membership stays `detaching`;
- its job is `failed` and its cursor is kept, with the reason, the phase and
  the time it blocked.

The repository's detach intent, written when it accepted the start, keeps
the detach's networks, its scratch run id and, from the swap's transaction
on, the time its swap committed. These do not depend on the job's cursor:
the detach's cleanup and the repository's erase delete that run's scratch
objects with or without it, and a detach started again without it after
its swap only sends the notification.

After the swap a detach never blocks: telling the networks and the
directory is retried without a limit (see
[limits.md](limits.md#maintenance-and-retention) for the intervals).

## Reading where it stands

`RepoDO.detachStatus()` answers, for operators:

| Field | Meaning |
|---|---|
| `state` | `detaching` (its job is queued or running), `blocked`, or `detached` |
| `operationId`, `oldNetworkId`, `newNetworkId`, `begunAt`, `resolvedAt` | The start the repository accepted |
| `swappedAt` | When the swap committed, as the intent recorded it; null before the swap (and for a detach swapped by a release that did not record it) |
| `job` | The job's state, its failed attempts in a row and its last error |
| `phase`, `round`, `outputs` | Where the cursor is: `mark`, `write`, `verify`, `prune`, `swap` or `notify`; the round; the finished output packs waiting for the swap |
| `freezeUntil`, `freezeLapses` | The current write freeze's deadline, and how many freezes lapsed |
| `notifyFailures` | After the swap: notifications that failed in a row |
| `blocked` | `reason`, `at`, `phase` and `error`, while blocked |
| `cursor` | The job's cursor as stored, also when this version cannot read it |

There is no admin route or CLI command for it or for `resumeDetach` yet:
both are RPC methods of the repository's Durable Object.

The metric `git.maintenance` with `job = detach` counts `blocked_<reason>`,
`freeze_lapsed`, `notify_failed`, `resumed`, `swapped` and `block_retried`
(a block that failed on the job's last attempt, its freeze release say, and
is tried again: the job stays queued so it does not end with the freeze
held) ([metrics.md](metrics.md)).

## What to do, by reason

Mend the cause, then call `RepoDO.resumeDetach()`. It continues from the
saved cursor (its round, outputs and run), and answers `not_blocked` for a
detach that is not blocked, and `repo_deleted` for a repository being
deleted.

| `blocked.reason` | Cause | Before resuming |
|---|---|---|
| `missing_object` | The closure (refs, recent reflog entries, published releases) names an object no pack the repository reads holds; `error` names it | Push the object again. Moving the ref off it is not enough on its own: the old tip stays a root while its reflog entries are within the retention (90 days), as long as a pack still holds it, and another ref, a published release or a CI run's commit may reach the object too. Resuming begins the round again, so the new pack is read |
| `too_large` | A round would rewrite more than garbage collection may: old-network packs of more objects than `maxRewriteObjects`, or a rewrite over one of the rewrite limits (source packs, source objects, source pack bytes, or the R2 calls a slice needs; see [limits.md](limits.md#maintenance-and-retention)). For a refused rewrite, `error` starts with `rewrite_refused:` and names the limit; the output it was writing is discarded | Nothing makes the object, source pack or byte limits fit today; leave it blocked. Resuming begins the round again, in a new output, so a refusal by R2 calls of an output begun before plans were saved may not recur |
| `retries_exhausted` | A step kept failing: an R2, D1 or Durable Object outage, say; `error` is the last failure, or `slices lost with their lease` when the object kept resetting mid-slice | Wait for the outage to end |
| `too_busy` | Its write freeze lapsed 3 times: pushes kept moving the refs faster than a round finishes | Resume at a quieter time. Its lapses are reset |
| `unreadable_cursor` | The job has no cursor, or one this version cannot read (a newer release wrote it, and the deployment was rolled back, or its run id is not a ULID) | A missing cursor resumes from the start. For one of another version, deploy that version again and call its `resumeDetach()`: the job stays failed until then. Or call `resumeDetach({ fromStart: true })` here to start again from the intent. Before the swap its rounds begin again (`fromStart: true` in the answer) under the run id the intent recorded, so the old run's scratch objects are deleted with the new round's. Once the intent recorded the swap (`swappedAt`), it only sends the notification (`fromStart: false`): no other round or swap. A cursor this version reads past the swap is always continued, `fromStart` or not. A detach begun by a release that did not record the run id records it from its cursor at its next slice; one whose cursor was lost first takes the run id the cursor names, if the cursor is JSON with one. One swapped by such a release runs another round and swap (moving nothing more, counted in `swapped` again) before it notifies |
| `stopped` | The job ended without blocking itself: stopped by the repository's deletion, or failed by an older version | Resume, unless the repository is being deleted |

## With the repository's other lifecycles

- **Deletion wins.** The deletion's first step stops every job, the
  detach's included, and resuming is refused from then on. The erase
  leaves every network the repository was recorded in, the old and the new
  one. A notification is never sent after the deletion stopped the job: the
  erase waits while any slice runs in the object. The erase deletes the
  scratch objects of the run the intent recorded, whatever the job's cursor
  says. One already on its way
  when the object reset is undone on arrival: the new network removes a
  root the directory no longer lists as active.
- **Transfer** does not touch it: the detach is keyed by the repository, not
  its owner. A blocked detach can be resumed after the transfer.
- **Restore** (a new restore generation): a detach not yet resolved,
  blocked or not, is queued again with its round begun again and its
  outputs dropped, since their bytes and its scratch objects may be gone
  or of a later state than the restored cursor. Its slices wait until the
  restored repository has claimed its networks' packs again (`network_reclaim`). One already past its swap
  sends its notification again. A cursor this version cannot read is left
  as it is. Restoring to a point before a detach that has since completed
  is not supported: the old network records the repository as `detached`,
  and the restore's reconciliation can still answer `verified`, with no
  network listed when the fork has no packs. Check the repository's
  membership in the network it records (and each network reconciliation
  lists); a `detached` one is resolved by hand.
- **Rollback.** The cursor's version stays 1; this release adds only
  optional fields, which the previous release ignores. RepoDO v62 adds the
  intent's `run_id` and `swapped_at`; a release before it neither reads
  nor writes them, so a detach it begins or swaps leaves them null. That release cannot
  resume a blocked detach (it has no `resumeDetach`), and keeps its own
  10-minute freeze for a detach it runs.

## Not measured

The freeze deadline, the back-off and the number of lapses are Proposed.
No bench has timed a round, the freeze or the swap on a deployment, so it
is not known how large a repository can detach within the freeze. Until a
detach copies only what moved since its last round, a large busy repository
may end as `too_busy`.
