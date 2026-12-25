import { type OperationDef, registry } from "@fyrden/api-contract";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { type AppEnv, createApp } from "../src/app.js";
import { mountOperation } from "../src/rest/mount.js";

// Every route the API Worker serves either comes from a registry operation
// (whose authorization the authz.* files test) or is listed here, with how
// it authenticates a request and the file that tests it. A new mount fails
// until it is listed.

interface Mount {
  readonly routes: readonly string[];
  /** Handlers on each route, middleware included, when more than one. */
  readonly handlers?: number;
  readonly auth: string;
  readonly test: string | readonly string[];
}

const MOUNTS: readonly Mount[] = [
  {
    routes: ["ALL /*"],
    handlers: 2,
    auth: "none: the request id and logging middleware in front of every route",
    test: "obs.test.ts",
  },
  {
    routes: ["GET /healthz"],
    auth: "none: a health report, limited per client",
    test: "healthz.test.ts",
  },
  {
    routes: ["POST /v0/admin/bootstrap"],
    auth: "the deployment's bootstrap secret",
    test: "bootstrap.test.ts",
  },
  {
    routes: ["GET /oauth/authorize", "POST /oauth/authorize"],
    auth: "the signed-in session's consent to a registered client (OAuth 2.1 with PKCE)",
    test: "oauth.test.ts",
  },
  {
    routes: ["POST /oauth/register"],
    auth: "none: public client registration, limited per client",
    test: "oauth.test.ts",
  },
  {
    routes: ["POST /oauth/token"],
    auth: "an authorization code with its PKCE verifier, client id and redirect URI, or a refresh token with its client id (each with a DPoP proof when bound to a key), or an agent's own token and grant id for a token exchange (with a proof where the agent's owner requires DPoP)",
    test: ["oauth.test.ts", "oauth-dpop.test.ts", "delegation.test.ts"],
  },
  {
    routes: ["POST /oauth/revoke"],
    auth: "the token to revoke with the client id it was issued to (RFC 7009)",
    test: "oauth.test.ts",
  },
  {
    routes: [
      "GET /.well-known/oauth-authorization-server",
      "GET /.well-known/oauth-protected-resource/:resource",
    ],
    auth: "none: public OAuth metadata",
    test: "oauth.test.ts",
  },
  {
    routes: ["POST /auth/token"],
    auth: "a personal access token with the user's full rights, exchanged for a session",
    test: "login.test.ts",
  },
  {
    routes: [
      "GET /auth/sign-in",
      "GET /auth/session",
      "POST /auth/logout",
      "POST /auth/passkeys/registration-options",
      "POST /auth/passkeys/registration",
      "POST /auth/passkeys/sign-in-options",
      "POST /auth/passkeys/sign-in",
    ],
    auth: "passkeys and the session cookie they issue",
    test: "login.test.ts",
  },
  {
    routes: ["POST /auth/email/events"],
    auth: "the email provider's webhook signature",
    test: "email-suppressions.test.ts",
  },
  {
    routes: ["GET /api/notifications/live"],
    auth: "a WebSocket ticket (notifications.live_ticket), presented with the credential that took it, which must still hold",
    test: "live.test.ts",
  },
  {
    routes: ["GET /api/repos/:owner/:repo/actions/runs/:run_id/jobs/:job_id/logs/live"],
    auth: "a WebSocket ticket for one job's log (actions.runs.jobs.live_ticket), presented with the credential that took it, which must still read the repository's actions",
    test: "runner.logs.viewers.test.ts",
  },
  {
    routes: ["ALL /api/actions/*"],
    auth: "the runner protocol: a registration token to register, then the runner's own credentials (Ping is public); its methods dispatch inside the mount",
    test: "runner.register.test.ts",
  },
  {
    routes: ["ALL /api/ci/artifact-blobs/*"],
    auth: "a signed, expiring artifact URL; its methods dispatch inside the mount",
    test: "ci.artifacts.signed-url.test.ts",
  },
  {
    routes: ["ALL /twirp/github.actions.results.api.v1.ArtifactService/:method"],
    auth: "a CI runtime token for the running job",
    test: "ci.artifacts.routes.refusals.test.ts",
  },
  {
    routes: ["GET /api/openapi.json"],
    auth: "none: the public API description",
    test: "rest.test.ts",
  },
  {
    routes: ["GET /*"],
    handlers: 2,
    auth: "only a request for a Markdown twin (markdownTwinOf), else the next route; a bearer token, DPoP-bound token or session, each read a registry operation run by the executor; with no credential, the repository's from anonymous repos.get where the deployment serves anonymous reads",
    test: "markdown.twins.test.ts",
  },
  {
    routes: ["GET /api/repos/:owner/:repo/raw/:path{.+}"],
    handlers: 2,
    auth: "a bearer token, and the repository's contents permission",
    test: "browse.contents.test.ts",
  },
  {
    routes: [
      "GET /api/repos/:owner/:repo/actions/runs/:run_id/jobs/:job_id/logs",
      "GET /api/v3/repos/:owner/:repo/actions/runs/:run_id/jobs/:job_id/logs",
    ],
    handlers: 3,
    auth: "a bearer token, and the repository's actions permission",
    test: "runner.logs.pages.test.ts",
  },
  {
    routes: [
      "GET /api/repos/:owner/:repo/actions/runs/:run_id/artifacts/:artifact_id/zip",
      "GET /api/v3/repos/:owner/:repo/actions/runs/:run_id/artifacts/:artifact_id/zip",
    ],
    handlers: 3,
    auth: "a bearer token, and the repository's actions permission",
    test: "ci.artifacts.ops.test.ts",
  },
  {
    routes: [
      "PUT /api/repos/:owner/:repo/releases/assets/uploads/:upload_id/parts/:part",
      "GET /api/repos/:owner/:repo/releases/download/:rest{.+}",
    ],
    handlers: 2,
    auth: "a bearer token, and the repository's contents permission",
    test: "release-assets.authz.test.ts",
  },
  {
    routes: [
      "GET /api/repos/:owner/:repo/tarball",
      "GET /api/repos/:owner/:repo/tarball/:ref{.+}",
      "GET /api/repos/:owner/:repo/zipball",
      "GET /api/repos/:owner/:repo/zipball/:ref{.+}",
    ],
    handlers: 2,
    auth: "a bearer token, and the repository's contents permission",
    test: "archives.test.ts",
  },
  {
    routes: ["GET /api/orgs/:org/exports/:export_id/archive/:path{.+}"],
    handlers: 3,
    auth: "a bearer token of a user, and the organization's organization_exports:read permission (owners)",
    test: "org.exports.ops.test.ts",
  },
  {
    routes: ["ALL /mcp"],
    handlers: 5,
    auth: "a bearer token; each tool is a registry operation run by the same executor as REST; with no credential, the handshake, tools/list and the tools with an anonymous handler where the deployment serves anonymous reads",
    test: ["mcp.test.ts", "mcp.anonymous.test.ts"],
  },
  {
    routes: ["GET /unsubscribe", "HEAD /unsubscribe", "POST /unsubscribe"],
    auth: "a signed unsubscribe link",
    test: "unsubscribe.test.ts",
  },
  {
    routes: ["GET /:owner/:repo/info/refs", "POST /:owner/:repo/git-upload-pack"],
    handlers: 2,
    auth: "git smart HTTP: a token as HTTP Basic or bearer, and the repository's contents permission; with no credential, a public repository where the deployment serves anonymous git",
    test: "anonymous.reads.test.ts",
  },
  {
    routes: ["POST /:owner/:repo/git-receive-pack"],
    auth: "git smart HTTP: a token as HTTP Basic or bearer, and the repository's contents permission",
    test: "git-http.test.ts",
  },
  {
    routes: ["PUT /:owner/:repo/uploads/:upload_id/parts/:part"],
    auth: "a token as for git (an OAuth access token too) with the repository's contents write permission, and the upload's own principal",
    test: "push.chunked-upload.test.ts",
  },
  {
    routes: ["GET /:owner/:repo/archive/*"],
    auth: "none: answers 404 to every request",
    test: "git.action-grant.test.ts",
  },
];

const testFiles = Object.keys(import.meta.glob("./*.test.ts")).map((path) =>
  path.replace("./", ""),
);

type Routed = { method: string; path: string };

function counts(routes: readonly Routed[], into = new Map<string, number>(), sign = 1) {
  for (const { method, path } of routes) {
    const key = `${method} ${path}`;
    into.set(key, (into.get(key) ?? 0) + sign);
  }
  return into;
}

/**
 * For each method and path, how many more handlers the app routes there
 * than the registry's operations do (middleware counts as a handler); none
 * where they agree. A negative count is an operation's route gone.
 */
function beyondRegistry(app: readonly Routed[]): Record<string, number> {
  const operations = new Hono<AppEnv>();
  for (const op of registry as readonly OperationDef[])
    mountOperation(operations, op, async () => ({}));
  const delta = counts(operations.routes, counts(app), -1);
  return Object.fromEntries([...delta].filter(([, n]) => n !== 0).sort());
}

const listed = () =>
  Object.fromEntries(
    MOUNTS.flatMap((m) => m.routes.map((route) => [route, m.handlers ?? 1] as const)).sort(),
  );

describe("routes outside the operation registry", () => {
  it("are each listed with how they authenticate and the file that tests them", () => {
    expect(beyondRegistry(createApp().routes)).toEqual(listed());
  });

  it("are tested by files that exist", () => {
    for (const mount of MOUNTS)
      for (const file of [mount.test].flat()) expect(testFiles, mount.routes[0]).toContain(file);
  });

  it("include a new route, a route shadowing an operation's or a listed one, and an operation's route the app lost (not one lost by mountOperation itself, which rest.test.ts checks)", () => {
    const app = createApp();
    app.get("/api/checked", (c) => c.text(""));
    app.get("/api/user", (c) => c.text(""));
    app.get("/healthz", (c) => c.text(""));
    const seen = beyondRegistry(app.routes);
    expect(seen["GET /api/checked"]).toBe(1);
    expect(seen["GET /api/user"]).toBe(1);
    expect(seen["GET /healthz"]).toBe(2);
    const lost = createApp().routes.filter((r) => r.path !== "/api/v3/user");
    expect(beyondRegistry(lost)["GET /api/v3/user"]).toBeLessThan(0);
  });
});
