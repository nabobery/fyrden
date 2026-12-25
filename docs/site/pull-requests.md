# Pull requests and reviews

Open a pull request, review it, resolve its conflicts and merge it, from the web UI, the REST API or MCP. The CLI covers opening, reviewing and merging.

Pull requests use GitHub's REST shape under `$API/api/repos/{owner}/{repo}/pulls`. All limits are in [Pull requests](../operations/limits.md#pull-requests).

## Opening a pull request

Push the head branch first, here `greeting`, then open the pull request:

```sh
curl -sS -X POST "$API/api/repos/alice/hello/pulls" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title": "Add greeting", "head": "greeting", "base": "main"}'
```

- Anyone who can read the repository can open one.
- `head` is a branch of the same repository, or `owner:branch` for a branch of a fork in the same fork network. Add `head_repo` when that owner has more than one fork in the network.
- `draft: true` opens a draft. A draft cannot merge.
- `maintainer_can_modify` (author only, default false) lets people with write access to the base update a head branch in your fork.

Fyrden refuses a pull request whose head has no commits the base lacks, whose head and base are the same branch, or that duplicates an open pull request between the same two branches.

While a pull request is open, `refs/pull/<number>/head` follows its head branch and can be fetched.

## Changing a pull request

`PATCH /repos/{owner}/{repo}/pulls/{number}` changes `title`, `body`, `base`, `draft` and `state` (`open` or `closed`). Pass `expected_version` to refuse the change if someone else edited the pull request first.

The author edits, retargets, closes and reopens their own pull request. On someone else's, `triage` can close and reopen, and `push` (write) can do the rest.

## Reviews

A review names the head commit it reviewed. Read it from the pull request, then review as someone other than the author (here `$REVIEWER_TOKEN`, a collaborator's token):

```sh
HEAD_SHA=$(curl -sS "$API/api/repos/alice/hello/pulls/1" \
  -H "Authorization: Bearer $TOKEN" | jq -r .head.sha)

curl -sS -X POST "$API/api/repos/alice/hello/pulls/1/reviews" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"event\": \"APPROVE\", \"commit_id\": \"$HEAD_SHA\"}"
```

- `event` is `APPROVE`, `REQUEST_CHANGES` or `COMMENT`. Requesting changes and commenting need a `body`.
- `commit_id` is the head commit you reviewed. Without `dismiss_stale_reviews_on_push` in a ruleset, each reviewer's latest review counts even after a push; with it, only reviews of the current head count. `require_last_push_approval` also needs an approval of the current head from someone other than the last pusher.
- The author can only comment on their own pull request.
- Anyone who can read the repository can review. Whether a review counts toward a merge is decided when merging: only people with write access count, one vote each, and an agent acting for a person counts as that person. Reviews by agents count only when the ruleset sets `allow_agent_approvals`.
- A review that stops counting keeps its state; it is not dismissed.
- `PUT /repos/{owner}/{repo}/pulls/{number}/reviews/{review_id}/dismissals` dismisses a review, with a message. It needs write access.

Request reviewers at `/pulls/{number}/requested_reviewers`. `GET /pulls/{number}/code-owners` shows who owns the changed paths under the base branch's `CODEOWNERS`, and a ruleset can require their approval.

### Line comments and suggestions

`POST /repos/{owner}/{repo}/pulls/{number}/comments` comments on lines of a file at a head the pull request has had: `path`, `line` (and `start_line` for a range), `side` (`RIGHT` for the head, `LEFT` for the base), and `commit_id`. Reply with `in_reply_to`.

Comments form threads. `PUT /pulls/{number}/threads/{thread_id}/resolution` resolves a thread and `DELETE` on the same path reopens it. A ruleset with `required_review_thread_resolution` refuses a merge while any thread is unresolved.

A suggestion is a fenced ```` ```suggestion ```` block in a line comment. `POST /pulls/{number}/suggestions/apply` applies up to 50 of them as one commit on the head branch. Fyrden makes and signs that commit, credits the suggestions' authors with `Co-authored-by`, and resolves their threads. Check `threads_resolved` in the answer: when it is `false` the commit still stands, but the threads were left as they were.

## Is it ready to merge?

`GET /repos/{owner}/{repo}/pulls/{number}/status` answers in one call: the head SHA, mergeability, conflicts, required checks, review state and unresolved threads. It is advisory: it does not promise a merge will succeed, and parts of it are `pending` until background work has checked the current base and head.

`GET /pulls/{number}/required-checks` lists each check the base branch's rulesets require, and whether it passed on the head.

## Conflicts

`GET /repos/{owner}/{repo}/pulls/{number}/conflicts` lists the conflicts of merging the base branch into the head. Each file has a kind: `content`, `add_add`, `modify_delete`, `file_directory`, `mode`, `symlink`, `submodule`, `binary` or `too_large`. Files marked `editable` (text conflicts) come with git's conflict markers and can be resolved without a clone. A pull request with any other conflict has to be merged locally and pushed.

`POST /pulls/{number}/conflicts` takes the `conflict_snapshot` from that answer and `files`, a list of `{"path", "content"}` with the resolved content of every conflicted file. Fyrden commits one merge of the base into the head branch, signed with its platform key. If either branch moved since the snapshot, it refuses with `409` so you can read the conflicts again.

The web UI has a conflict editor that does the same ([ADR-0013](decisions/0013-merge-strategies-mergeability-and-conflict-editor.md)).

`PUT /pulls/{number}/update-branch` merges the base into the head when nothing conflicts.

## Merging

```sh
curl -sS -X PUT "$API/api/repos/alice/hello/pulls/1/merge" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"merge_method\": \"squash\", \"sha\": \"$HEAD_SHA\"}"
```

- `merge_method` is `merge` (default), `squash` or `rebase`.
- `sha` makes the merge fail if the head is not that commit.
- Merging needs write access. Drafts, pull requests with conflicts, and pull requests the base branch's rulesets refuse answer `405` with the reason.
- Fyrden makes the merge commit itself and signs it with its platform key when the deployment has one. A rebase merge replays up to 250 commits and refuses a pull request that contains a merge commit.

Required checks are judged on the pull request's head. Fyrden does not build a test merge commit.

## From the CLI

The `fyrden pr` commands cover opening, reviewing and merging. `pr conflicts` lists conflicts but does not resolve them. The reviewer runs `pr review` with their own login or `FYRDEN_TOKEN`:

```sh
fyrden pr create --title "Add greeting" --head greeting
fyrden pr status 1
FYRDEN_TOKEN="$REVIEWER_TOKEN" fyrden pr review 1 --approve
fyrden pr merge 1 --method squash
```

See [CLI and SDK](cli-and-sdk.md).

## Stacked pull requests

When one pull request targets another pull request's head branch in the same repository, Fyrden tracks the chain as a stack and can merge and rebase its layers bottom-first with a durable land executor. See [Stacked pull requests](stacked-pull-requests.md) and [Agent recipes](agent-recipes.md#review-and-land-a-stack).
