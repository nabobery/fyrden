# Quickstart

Deploy Fyrden, create the first admin and a user, then push and clone a repository.

The examples use `curl` and `jq`. `$API` is the origin of your `fyrden-api` Worker, for example `https://fyrden-api.<your-subdomain>.workers.dev`. The `fyrden-web` origin works too, because it forwards API and git paths to `fyrden-api`.

## 1. Deploy

You need Node 24 or later, pnpm, and a Cloudflare account with R2 and Workers Analytics Engine switched on (each is enabled once in the dashboard). Log in with `wrangler login` first.

```sh
git clone https://github.com/nabobery/fyrden.git
cd fyrden
pnpm install
node packages/cli/src/index.ts doctor
node packages/cli/src/index.ts deploy --plan free   # or --plan paid
```

`deploy` creates the D1 databases, R2 buckets, queues and KV namespace if they are missing, applies migrations, deploys `fyrden-api` and then `fyrden-web`, and prints a one-time bootstrap secret. Keep it for the next step. [Self-hosting and upgrades](self-hosting.md) covers the options.

To try Fyrden on your machine instead, see [Run it locally](#run-it-locally) below.

## 2. Create the first admin

The bootstrap secret creates the instance's first administrator once. The response holds the admin's personal access token. It is shown only this time and lasts 30 days.

```sh
ADMIN_TOKEN=$(curl -sS -X POST "$API/v0/admin/bootstrap" \
  -H "X-Fyrden-Bootstrap-Secret: $BOOTSTRAP_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"handle": "admin"}' | jq -r .token)
```

A second bootstrap answers `409 already_bootstrapped`.

## 3. Create a user and a token

As the admin, create a user, then a personal access token for that user:

```sh
USER_ID=$(curl -sS -X POST "$API/api/admin/users" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"handle": "alice"}' | jq -r .id)

TOKEN=$(curl -sS -X POST "$API/api/admin/users/$USER_ID/tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"expires_in_days": 30}' | jq -r .token)
```

A token with no `scopes` carries the user's full rights. Tokens look like `fyrden_pat_...`. Fyrden stores only a hash, so copy the token now.

Check who the token belongs to:

```sh
curl -sS "$API/api/user" -H "Authorization: Bearer $TOKEN"
```

## 4. Create a repository and push

```sh
curl -sS -X POST "$API/api/user/repos" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "hello"}'
```

New repositories are private. Push a first commit with stock git. Git authenticates with HTTP Basic: the username is ignored and the password is the token.

```sh
mkdir hello && cd hello
git init -b main
echo "# hello" > README.md
git add README.md
git commit -m "First commit"
git remote add origin "$API/alice/hello.git"
git push origin main     # username: any value, password: $TOKEN
```

Then clone it somewhere else:

```sh
git clone "$API/alice/hello.git" hello-copy
```

[Git access](git-access.md) shows how to keep the token out of prompts and shell history, and how to mint short-lived git tokens.

## 5. Open the web UI

Open the `fyrden-web` Worker's URL and sign in with a personal access token that has the user's full rights (no scopes). The web UI then offers to add a passkey for later sign-ins.

## Next steps

- [Repositories](repositories.md) and [Pull requests and reviews](pull-requests.md)
- [Agents and MCP](agents-and-mcp.md) to connect a coding agent
- [CLI and SDK](cli-and-sdk.md) to script against the API
- The OpenAPI document at `$API/api/openapi.json`

## Run it locally

You can run `fyrden-api` on your machine with `wrangler dev --local`, which emulates D1, R2, KV, queues and Durable Objects. This is for trying Fyrden out and for development; it is not a deployment.

From a checkout, after `pnpm install`, write the five secrets the API needs to an env file, apply the D1 migrations and start the Worker:

```sh
STATE="$HOME/.fyrden-local"   # outside the checkout: dev.env holds secrets
umask 077
mkdir -p "$STATE"
chmod 700 "$STATE"
if [ ! -e "$STATE/dev.env" ]; then
  {
    echo "BOOTSTRAP_SECRET=$(openssl rand -hex 32)"
    echo "SIGNING_KEY=$(openssl rand -base64 32)"
    echo "WEBHOOKS_KEY=$(openssl rand -base64 32)"
    echo "CI_SECRETS_KEY=$(openssl rand -base64 32)"
    echo "EMAIL_KEY=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
  } > "$STATE/dev.env"
fi

cd apps/api
pnpm exec wrangler d1 migrations apply DIRECTORY --local --persist-to "$STATE/state"
pnpm exec wrangler d1 migrations apply ORG_READ --local --persist-to "$STATE/state"
pnpm exec wrangler dev --local -c wrangler.jsonc \
  --persist-to "$STATE/state" --env-file "$STATE/dev.env" \
  --ip 127.0.0.1 --port 8787
```

Running it again keeps the existing `dev.env`: the local database persists in `$STATE/state`, and new keys would leave what was stored with the old ones unreadable, such as CI secrets encrypted with `CI_SECRETS_KEY`.

In another shell, set `API=http://127.0.0.1:8787` and `BOOTSTRAP_SECRET` to the value in `dev.env`, then follow steps 2 to 4. Git accepts the plain `http://` URL. Check the Worker is up with `curl "$API/healthz"`.
