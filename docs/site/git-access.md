# Git access

Clone and push Fyrden repositories with stock git over HTTPS, using a token as the password.

Fyrden serves git's smart HTTP protocol. Git over SSH is not built: [ADR-0008](decisions/0008-git-transport-https-first-ssh-gateway-later.md) records the decision to ship HTTPS first and an SSH gateway later.

## Repository URLs

```text
https://<host>/<owner>/<repo>.git
```

The `.git` suffix is optional. `<host>` can be the `fyrden-api` origin or the `fyrden-web` origin; the web Worker forwards git requests to the API.

## Authentication

Git uses HTTP Basic authentication. Fyrden ignores the username and reads the password as a token. Two kinds of token work:

- A personal access token (`fyrden_pat_...`).
- A git token (`fyrden_git_...`), a token typed for git. The usual way to get one is `POST /api/user/git-tokens`, below, which mints one for at most an hour. `POST /api/user/tokens` and the admin token operation can also make `type: "git"` tokens with a lifetime in days.

A request without credentials gets `401` with a Basic challenge, so git asks for a username and password. A repository that does not exist and one you cannot read both answer `404`.

OAuth access tokens issued to MCP clients are not accepted for git. An OAuth client that needs git mints a git token instead.

### Keep the token out of prompts

Use a credential helper. For one command, you can instead pass the token as a header through the environment, which keeps it out of the command line (`--config-env` needs git 2.31 or later):

```sh
FYRDEN_AUTH="Authorization: Bearer $TOKEN" git --config-env=http.extraHeader=FYRDEN_AUTH clone "$API/alice/hello.git"
```

Putting the token in the URL (`https://x-access-token:$TOKEN@<host>/...`) also works, but the token then lands in shell history and in `.git/config`.

### Git tokens

A git token is a short-lived token for stock git, minted from the credential you already hold:

```sh
curl -sS -X POST "$API/api/user/git-tokens" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"expires_in_minutes": 30}'
```

- `expires_in_minutes` is 1 to 60, default 60. It never outlives the token that minted it.
- It carries `contents:write`, or `contents:read` if that is all the caller's scopes allow.
- It keeps the caller's identity. An agent acting under a delegation grant gets one tied to that grant, and revoking the grant stops it.
- It is the only token an MCP client can mint (tool `create_git_token`).

## Protocol support

| Feature | Supported |
|---|---|
| Fetch and clone | Protocol v2 only. Protocol v0 and v1 and the dumb HTTP protocol are refused |
| Shallow clones | Yes: `--depth`, `--deepen`, `--unshallow` |
| Partial clone (`--filter`) | No |
| Push | `report-status`, `side-band-64k`, `atomic`, `ofs-delta`, `push-options` |
| Object format | SHA-1 only |
| Server-side hooks | No |
| Git LFS | No |

The full list is in [Limits](../operations/limits.md#not-supported).

## Large pushes

A push is one HTTP request, and Cloudflare caps request bodies by plan: 100 MB on Free and Pro and on `workers.dev` ([request body limit](../operations/limits.md#request-body-limit)). A larger `git push` fails with HTTP 413 before Fyrden sees it, and nothing changes. For a push larger than that, use `fyrden push`, which runs in any git checkout:

```sh
cd hello                       # the repository you are pushing
fyrden push --chunked origin main
```

`fyrden` is the CLI from a Fyrden checkout; see [CLI and SDK](cli-and-sdk.md) for the alias.

`fyrden push <remote> <refspec...>` builds the pack `git push` would send and checks its size first. When the pack fits, it runs `git push`. Without `--chunked`, a pack over the limit stops with a message that names `--chunked`. With `--chunked`, the pack is uploaded in parts through an upload session, even when it would fit in one request, and completing the session updates the refs like a push. It reads the token from `FYRDEN_TOKEN`, the remote URL's password, or a git credential helper.

Part sizes, session lifetime and the largest pack are listed under [Chunked upload sessions](../operations/limits.md#chunked-upload-sessions).

## Commit signing

Fyrden verifies SSH signatures on commits. Upload an Ed25519 public key (`ssh-ed25519`) as a signing key:

```sh
curl -sS -X POST "$API/api/user/ssh_signing_keys" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"title\": \"laptop\", \"key\": \"$(cat ~/.ssh/id_ed25519.pub)\"}"
```

A commit shows as verified when its signature is valid and either:

- the key is one of yours and the committer email is your Fyrden no-reply address, `<user id>@users.noreply.<host>`; or
- the key is a Fyrden platform key.

Agents add their own signing keys with their own tokens, and their commits use `<agent id>@users.noreply.<host>`. GPG signatures and other SSH key types are not supported. These signing keys are for verifying commits only. They do not give git access.

When the deployment has a `SIGNING_KEY` secret (`fyrden deploy` creates one), Fyrden signs the commits it makes itself, such as merges and file writes through the API, with its platform key as an Ed25519 SSH signature. Without it those commits are unsigned. `GET /api/meta/signing-keys` lists the platform keys. To check such a commit locally with `git verify-commit`, set `gpg.format = ssh`, add the platform key to an allowed signers file, and point `gpg.ssh.allowedSignersFile` at it. A ruleset with the `required_signatures` rule refuses unverified commits on a branch.
