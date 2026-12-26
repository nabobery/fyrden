// A repository's llms.txt and the Markdown twins of its page, an issue's and a pull request's,
// built from the registry operations' answers: role holders see the repository at one commit;
// a reader only by its being public (anonymous, or signed in with no role) sees what anonymous
// repos.get shows, and signed in, its issues and pull requests too; anonymous, those stay closed.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  capBytes,
  codeSpan,
  LLMS_TXT_MAX_BYTES,
  llmsText,
  TWIN_COMMENTS,
  TWIN_MAX_BYTES,
} from "../src/markdown/render.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { dpopKey } from "./helpers/dpop.js";
import { code, form, registered, signedIn } from "./helpers/oauth.js";
import { scopedToken } from "./helpers/principals.js";

const ORIGIN = "https://fyrden.test";
const IP = "203.0.113.11";
const READS = { FYRDEN_ANONYMOUS_READS: "on" };

let owner: Who;
let shown: string;
let hidden: string;
let head: string;

/** `target` with its `prepare` calls recorded in `statements`, its sessions' too. */
function recorded<T extends object>(target: T, statements: string[]): T {
  return new Proxy(target, {
    get(inner, prop) {
      const value = Reflect.get(inner, prop);
      if (prop === "prepare")
        return (query: string) => {
          statements.push(query);
          return (value as (q: string) => unknown).call(inner, query);
        };
      if (prop === "withSession")
        return (...args: unknown[]) =>
          recorded((value as (...a: unknown[]) => object).apply(inner, args), statements);
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
}

/** A GET of `path` from the app with `overrides` on its env, and the storage it reached. */
async function get(
  path: string,
  headers: Record<string, string> = {},
  overrides: Record<string, unknown> = {},
) {
  const statements: string[] = [];
  const objects: string[] = [];
  const repos = new Proxy(env.REPO, {
    get(inner, prop) {
      const value = Reflect.get(inner, prop);
      if (prop === "getByName")
        return (name: string) => {
          objects.push(name);
          return inner.getByName(name);
        };
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
  const ctx = createExecutionContext();
  const streamed = await createApp().fetch(
    new Request(`${ORIGIN}${path}`, { headers }),
    { ...env, DIRECTORY: recorded(env.DIRECTORY, statements), REPO: repos, ...overrides } as Env,
    ctx,
  );
  const text = await streamed.text();
  const res = new Response(text, streamed);
  await waitOnExecutionContext(ctx);
  return { res, text, statements, objects };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const anonymous = { "CF-Connecting-IP": IP };

const twins = (name: string) => ({
  repo: `/${owner.handle}/${name}?format=markdown`,
  llms: `/${owner.handle}/${name}/llms.txt`,
  issue: `/${owner.handle}/${name}/issues/1.md`,
  pull: `/${owner.handle}/${name}/pull/2.md`,
});

/** `env.REPO` with each object's `method` replaced by `around(inner call)`. */
function aroundMethod(method: string, around: (inner: () => Promise<unknown>) => Promise<unknown>) {
  return new Proxy(env.REPO, {
    get(repos, prop) {
      if (prop === "getByName")
        return (name: string) => {
          const stub = repos.getByName(name) as unknown as Record<
            string | symbol,
            (...a: unknown[]) => Promise<unknown>
          >;
          return new Proxy(stub, {
            get(target, key) {
              // Not thenable: an async function returns the stub itself.
              if (key === "then") return undefined;
              if (key === method)
                return (...args: unknown[]) =>
                  around(() => target[method]?.(...args) as Promise<unknown>);
              return (...args: unknown[]) => target[key]?.(...args);
            },
          });
        };
      const value = Reflect.get(repos, prop);
      return typeof value === "function" ? value.bind(repos) : value;
    },
  });
}

/** What a response tells apart, with the repository's name taken out. */
function shape(answer: { res: Response; text: string }, name: string) {
  return {
    status: answer.res.status,
    body: answer.text.replaceAll(name, "<name>").replace(/"request_id":"[^"]*"/, ""),
    headers: [...answer.res.headers.entries()]
      .filter(([key]) => key !== "date" && key !== "x-request-id")
      .map(([key, value]) => `${key}: ${value.replaceAll(name, "<name>")}`)
      .sort(),
  };
}

const MARKDOWN_HEADERS = {
  "content-type": "text/markdown; charset=utf-8",
  vary: "Accept",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function expectMarkdown(res: Response, html: string) {
  expect(res.status).toBe(200);
  for (const [name, value] of Object.entries(MARKDOWN_HEADERS))
    expect([name, res.headers.get(name)]).toEqual([name, value]);
  expect(res.headers.get("Link")).toBe(`<${ORIGIN}${html}>; rel="alternate"; type="text/html"`);
}

beforeEach(async () => {
  owner = await user();
  const make = async () => {
    const name = uniqueId("r");
    const path = `/repos/${owner.handle}/${name}`;
    expect((await api("POST", "/user/repos", owner.token, { name })).status).toBe(201);
    expect(
      (
        await api("POST", `${path}/file-commits`, owner.token, {
          branch: "main",
          message: "add",
          changes: [
            { path: "README.md", content: "# Hello\n\nA readme for ågents.\n" },
            { path: "src/index.ts", content: "export {};\n" },
          ],
        })
      ).status,
    ).toBe(201);
    return name;
  };
  shown = await make();
  hidden = await make();
  const path = `/repos/${owner.handle}/${shown}`;
  expect(
    (await api("PUT", `${path}/visibility`, owner.token, { visibility: "public" })).status,
  ).toBe(200);
  expect((await api("PATCH", path, owner.token, { description: "A public demo" })).status).toBe(
    200,
  );
  for (const name of [shown, hidden]) {
    const at = `/repos/${owner.handle}/${name}`;
    expect(
      (await api("POST", `${at}/issues`, owner.token, { title: "Broken", body: "It breaks." }))
        .status,
    ).toBe(201);
    expect(
      (await api("POST", `${at}/issues/1/comments`, owner.token, { body: "Seen it too." })).status,
    ).toBe(201);
    const main = await json<{ commit: { sha: string } }>(
      api("GET", `${at}/branches/main`, owner.token),
    );
    expect(
      (
        await api("POST", `${at}/git/refs`, owner.token, {
          ref: "refs/heads/feature",
          sha: main.body.commit.sha,
        })
      ).status,
    ).toBe(201);
    const pushed = await json<{ commit: { sha: string } }>(
      api("POST", `${at}/file-commits`, owner.token, {
        branch: "feature",
        message: "change",
        changes: [{ path: "b.txt", content: "b\n" }],
      }),
    );
    if (name === shown) head = pushed.body.commit.sha;
    expect(
      (
        await api("POST", `${at}/pulls`, owner.token, {
          title: "Fix it",
          body: "Fixes #1.",
          head: "feature",
          base: "main",
        })
      ).status,
    ).toBe(201);
  }
});

describe("a role holder's twins", () => {
  it("shows the repository at one commit: its summary, root files and README", async () => {
    const main = await json<{ commit: { sha: string } }>(
      api("GET", `/repos/${owner.handle}/${shown}/branches/main`, owner.token),
    );
    const sha = main.body.commit.sha;
    const { res, text } = await get(twins(shown).repo, bearer(owner.token));
    expectMarkdown(res, `/${owner.handle}/${shown}`);
    expect(text).toContain(`# ${owner.handle}/${shown}`);
    expect(text).toContain("A public demo");
    expect(text).toContain(sha);
    expect(text).toContain("`src/`");
    expect(text).toContain("`README.md`");
    expect(text).toContain("A readme for ågents.");

    const llms = await get(twins(shown).llms, bearer(owner.token));
    expect(llms.res.status).toBe(200);
    expect(llms.res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(llms.res.headers.get("Cache-Control")).toBe("no-store");
    expect(llms.res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(llms.text.startsWith(`# ${owner.handle}/${shown}\n`)).toBe(true);
    expect(llms.text).toContain(sha);
    expect(llms.text).toContain(`${ORIGIN}/${owner.handle}/${shown}/blob/${sha}/README.md`);
    expect(llms.text).toContain(`${ORIGIN}/${owner.handle}/${shown}?format=markdown`);
  });

  it("reads the root and the README at the commit it names, though the branch moves meanwhile", async () => {
    const at = `/repos/${owner.handle}/${shown}`;
    let moved = false;
    const moving = aroundMethod("browseBranch", async (branch) => {
      const found = await branch();
      if (!moved) {
        moved = true;
        expect(
          (
            await api("POST", `${at}/file-commits`, owner.token, {
              branch: "main",
              message: "later",
              changes: [
                { path: "README.md", content: "# Hello\n\nRewritten later.\n" },
                { path: "late.txt", content: "late\n" },
              ],
            })
          ).status,
        ).toBe(201);
      }
      return found;
    });
    for (const path of [twins(shown).repo, twins(shown).llms]) {
      moved = false;
      const before = await json<{ commit: { sha: string } }>(
        api("GET", `${at}/branches/main`, owner.token),
      );
      const { res, text } = await get(path, bearer(owner.token), { REPO: moving });
      expect([path, res.status, moved]).toEqual([path, 200, true]);
      expect(text).toContain(before.body.commit.sha);
      expect(text).not.toContain("late.txt");
      if (path === twins(shown).repo) {
        expect(text).toContain("A readme for ågents.");
        expect(text).not.toContain("Rewritten later.");
      }
      expect(
        (
          await api("POST", `${at}/file-commits`, owner.token, {
            branch: "main",
            message: "back",
            changes: [
              { path: "README.md", content: "# Hello\n\nA readme for ågents.\n" },
              { path: "late.txt", delete: true },
            ],
          })
        ).status,
      ).toBe(201);
    }
  });

  it("shows an issue and its comments, and a pull request pinned to its head commit", async () => {
    const issue = await get(twins(shown).issue, bearer(owner.token));
    expectMarkdown(issue.res, `/${owner.handle}/${shown}/issues/1`);
    expect(issue.text).toContain("# Broken (#1)");
    expect(issue.text).toContain("It breaks.");
    expect(issue.text).toContain("Seen it too.");

    const pull = await get(twins(shown).pull, bearer(owner.token));
    expectMarkdown(pull.res, `/${owner.handle}/${shown}/pull/2`);
    expect(pull.text).toContain("# Fix it (#2)");
    expect(pull.text).toContain("Fixes #1.");
    expect(pull.text).toContain(head);
    expect(pull.text).toContain("`feature`");
  });

  it("answers each page's own URL when Accept or ?format asks for Markdown, and leaves the rest", async () => {
    const base = `/${owner.handle}/${shown}`;
    const md = { ...bearer(owner.token), Accept: "text/markdown" };
    for (const [path, headers, html] of [
      [base, md, base],
      [`${base}/issues/1`, md, `${base}/issues/1`],
      [`${base}/pull/2`, md, `${base}/pull/2`],
      [`${base}/issues/1?format=markdown`, bearer(owner.token), `${base}/issues/1`],
      [`${base}/pull/2?format=markdown`, bearer(owner.token), `${base}/pull/2`],
    ] as const) {
      const { res } = await get(path, headers);
      expect([path, res.status]).toEqual([path, 200]);
      expectMarkdown(res, html);
    }
    for (const [path, headers] of [
      [base, { ...bearer(owner.token), Accept: "text/html" }],
      [`${base}/issues/1`, bearer(owner.token)],
      [`${base}/blob/main/README.md`, bearer(owner.token)],
    ] as const) {
      const { res } = await get(path, headers);
      expect([path, res.status]).toEqual([path, 404]);
    }
  });

  it("answers a page's URL as React Router matches it: a trailing slash, section names in any case", async () => {
    const base = `/${owner.handle}/${shown}`;
    const md = { ...bearer(owner.token), Accept: "text/markdown" };
    for (const [path, headers, html] of [
      [`${base}/`, md, base],
      [`${base}/Issues/1?format=markdown`, bearer(owner.token), `${base}/issues/1`],
      [`${base}/issues/1/`, md, `${base}/issues/1`],
      [`${base}/PULL/2`, md, `${base}/pull/2`],
    ] as const) {
      const { res } = await get(path, headers);
      expect([path, res.status]).toEqual([path, 200]);
      expectMarkdown(res, html);
    }
  });

  it("takes a twin before the Artifact Twirp router, whose prefix is a valid owner and repository", async () => {
    const { res, text } = await get(
      "/twirp/github.actions.results.api.v1.ArtifactService/llms.txt",
      bearer(owner.token),
    );
    expect([res.status, res.headers.get("Vary"), text]).toEqual([
      404,
      "Accept",
      expect.not.stringContaining("bad_route"),
    ]);
  });

  it("sends a pull request's number at /issues to the pull request's twin, as the page does", async () => {
    const base = `/${owner.handle}/${shown}`;
    for (const [path, headers, to] of [
      [`${base}/issues/2.md`, bearer(owner.token), `${base}/pull/2.md`],
      [`${base}/issues/2?format=markdown`, bearer(owner.token), `${base}/pull/2?format=markdown`],
      [`${base}/issues/2`, { ...bearer(owner.token), Accept: "text/markdown" }, `${base}/pull/2`],
    ] as const) {
      const { res } = await get(path, headers);
      expect([
        path,
        res.status,
        res.headers.get("Location"),
        res.headers.get("Cache-Control"),
      ]).toEqual([path, 302, `${ORIGIN}${to}`, "no-store"]);
    }
    const stranger = await user();
    const refused = await get(`/${owner.handle}/${hidden}/issues/2.md`, bearer(stranger.token));
    expect([refused.res.status, refused.res.headers.get("Location")]).toEqual([404, null]);
  });

  it("takes a DPoP-bound token with a proof for the twin's public URL", async () => {
    const key = await dpopKey();
    const clientId = await registered();
    const { cookie } = await signedIn();
    const { back, verifier } = await code(clientId, cookie, { resource: `${ORIGIN}/api` });
    const issued = await form(
      "/oauth/token",
      {
        grant_type: "authorization_code",
        code: back.searchParams.get("code") ?? "",
        redirect_uri: "http://127.0.0.1:8765/callback",
        client_id: clientId,
        code_verifier: verifier,
      },
      { DPoP: await key.proof("POST", `${ORIGIN}/oauth/token`) },
    );
    const { access_token: token } = await issued.json<{ access_token: string }>();
    for (const path of [twins(shown).repo, twins(shown).llms]) {
      const { res } = await get(path, {
        Authorization: `DPoP ${token}`,
        DPoP: await key.proof("GET", `${ORIGIN}${path}`, token),
      });
      expect([path, res.status]).toEqual([path, 200]);
    }
  });
});

describe("generated Markdown", () => {
  it("encodes file names in links and escapes them, and titles, as text", async () => {
    const at = `/repos/${owner.handle}/${shown}`;
    const names = ["notes#old.md", "what?.md", "100%.md", "a b.md", "[x].md", "tick`s.md"];
    expect(
      (
        await api("POST", `${at}/file-commits`, owner.token, {
          branch: "main",
          message: "odd names",
          changes: names.map((path) => ({ path, content: "x\n" })),
        })
      ).status,
    ).toBe(201);
    const sha = (
      await json<{ commit: { sha: string } }>(api("GET", `${at}/branches/main`, owner.token))
    ).body.commit.sha;
    const blob = `${ORIGIN}/${owner.handle}/${shown}/blob/${sha}`;
    const llms = (await get(twins(shown).llms, bearer(owner.token))).text;
    for (const line of [
      `- [notes\\#old.md](${blob}/notes%23old.md)`,
      `- [what?.md](${blob}/what%3F.md)`,
      `- [100%.md](${blob}/100%25.md)`,
      `- [a b.md](${blob}/a%20b.md)`,
      `- [\\[x\\].md](${blob}/%5Bx%5D.md)`,
      `- [tick\\\`s.md](${blob}/tick%60s.md)`,
    ])
      expect(llms.split("\n")).toContain(line);
    const twin = (await get(twins(shown).repo, bearer(owner.token))).text;
    expect(twin.split("\n")).toContain("- `` tick`s.md ``");

    const title = "Fix [it](x) `now`\n# and *this*";
    const made = await api("POST", `${at}/issues`, owner.token, { title, body: "b" });
    expect(made.status).toBe(201);
    const { number, title: stored } = (await made.json()) as { number: number; title: string };
    const issue = (await get(`/${owner.handle}/${shown}/issues/${number}.md`, bearer(owner.token)))
      .text;
    const heading = issue.split("\n")[0];
    expect(heading).toBe(
      `# ${stored
        .replaceAll("\n", " ")
        .replace(/[\\`*_[\]<>#|~&]/g, (ch) => `\\${ch}`)} (#${number})`,
    );
    expect(issue.split("\n")[1]).toBe("");
  });
});

describe("a README too large to read inline", () => {
  it("is named with the truncation marker and a link to it at the commit, not dropped", async () => {
    const name = uniqueId("r");
    expect((await api("POST", "/user/repos", owner.token, { name })).status).toBe(201);
    const at = `/repos/${owner.handle}/${name}`;
    expect(
      (
        await api("POST", `${at}/file-commits`, owner.token, {
          branch: "main",
          message: "big",
          changes: [{ path: "README.md", content: `# Big\n\n${"a".repeat(1024 * 1024 + 1)}\n` }],
        })
      ).status,
    ).toBe(201);
    const sha = (
      await json<{ commit: { sha: string } }>(api("GET", `${at}/branches/main`, owner.token))
    ).body.commit.sha;
    const { res, text } = await get(
      `/${owner.handle}/${name}?format=markdown`,
      bearer(owner.token),
    );
    expect(res.status).toBe(200);
    const lines = text.split("\n");
    expect(lines).toContain("## README.md");
    expect(lines).toContain(
      `[Truncated: this README is too large to include. Read it at ${ORIGIN}/${owner.handle}/${name}/blob/${sha}/README.md]`,
    );
  });
});

describe("advertised URLs", () => {
  it("name a repository or file ending .data by %2Edata, so each is its page or twin, not a data request", async () => {
    const name = `${uniqueId("r")}.data`;
    expect((await api("POST", "/user/repos", owner.token, { name })).status).toBe(201);
    const at = `/repos/${owner.handle}/${name}`;
    expect(
      (
        await api("POST", `${at}/file-commits`, owner.token, {
          branch: "main",
          message: "add",
          changes: [{ path: "notes.data", content: "x\n" }],
        })
      ).status,
    ).toBe(201);
    const sha = (
      await json<{ commit: { sha: string } }>(api("GET", `${at}/branches/main`, owner.token))
    ).body.commit.sha;
    const page = `${ORIGIN}/${owner.handle}/${name.slice(0, -5)}%2Edata`;
    const llms = await get(`/${owner.handle}/${name}/llms.txt`, bearer(owner.token));
    const lines = llms.text.split("\n");
    expect(lines).toContain(`- Page: ${page}`);
    expect(lines).toContain(`- [Overview](${page}?format=markdown): this repository as Markdown`);
    expect(lines).toContain(
      `- [notes.data](${ORIGIN}/${owner.handle}/${name}/blob/${sha}/notes%2Edata)`,
    );
    expect(lines).toContain(`- Clone: \`git clone ${ORIGIN}/${owner.handle}/${name}.git\``);
    expect(llms.res.headers.get("Link")).toBe(`<${page}>; rel="alternate"; type="text/html"`);
    const overview = await get(`${page.slice(ORIGIN.length)}?format=markdown`, bearer(owner.token));
    expectMarkdown(overview.res, page.slice(ORIGIN.length));
    expect(overview.text).toContain(`${owner.handle}/${name}`);
  });
});

describe("a caller whose role goes while its twin is read", () => {
  let bob: Who;
  beforeEach(async () => {
    bob = await user();
  });
  const grant = async () =>
    expect(
      (
        await api(
          "PUT",
          `/repos/${owner.handle}/${shown}/collaborators/${bob.handle}`,
          owner.token,
          {
            permission: "pull",
          },
        )
      ).status,
    ).toBeLessThan(300);
  const revoke = async () =>
    expect(
      (
        await api(
          "DELETE",
          `/repos/${owner.handle}/${shown}/collaborators/${bob.handle}`,
          owner.token,
        )
      ).status,
    ).toBeLessThan(300);

  it("reads the root entries with its role only, not by the repository's being public", async () => {
    await grant();
    const revoking = aroundMethod("browseBranch", async (branch) => {
      const found = await branch();
      await revoke();
      return found;
    });
    const { text } = await get(twins(shown).repo, bearer(bob.token), { REPO: revoking });
    expect(text).not.toContain("src/");
    expect(text).not.toContain("A readme");
  });

  it("reads the README with its role only, not by the repository's being public", async () => {
    await grant();
    const revoking = aroundMethod("browseContents", async (contents) => {
      const found = await contents();
      await revoke();
      return found;
    });
    const { text } = await get(twins(shown).repo, bearer(bob.token), { REPO: revoking });
    expect(text).not.toContain("A readme");
  });
});

describe("a reader only by the repository's being public", () => {
  it("anonymous: the repository twin and llms.txt hold what anonymous repos.get shows, no more", async () => {
    for (const path of [twins(shown).repo, twins(shown).llms]) {
      const { res, text } = await get(path, anonymous, READS);
      expect([path, res.status, res.headers.get("Cache-Control")]).toEqual([path, 200, "no-store"]);
      expect(text).toContain(`${owner.handle}/${shown}`);
      expect(text).toContain("A public demo");
      expect(text).not.toContain("A readme");
      expect(text).not.toContain("src/");
      expect(text).not.toMatch(/[0-9a-f]{40}/);
    }
  });

  it("signed in with no role: the same slice, and the public issues and pull requests", async () => {
    const stranger = await user();
    const repo = await get(twins(shown).repo, bearer(stranger.token));
    expectMarkdown(repo.res, `/${owner.handle}/${shown}`);
    expect(repo.text).not.toContain("A readme");
    expect(repo.text).not.toMatch(/[0-9a-f]{40}/);
    const issue = await get(twins(shown).issue, bearer(stranger.token));
    expectMarkdown(issue.res, `/${owner.handle}/${shown}/issues/1`);
    expect(issue.text).toContain("It breaks.");
    expect(issue.text).toContain("Seen it too.");
    const pull = await get(twins(shown).pull, bearer(stranger.token));
    expectMarkdown(pull.res, `/${owner.handle}/${shown}/pull/2`);
    expect(pull.text).toContain("Fixes #1.");
  });

  it("signed in with no role, by a token without contents:read: the summary, not a refusal", async () => {
    const stranger = await user();
    const token = await scopedToken(stranger.principalId, ["metadata:read"]);
    for (const path of [twins(shown).repo, twins(shown).llms]) {
      const { res, text } = await get(path, bearer(token));
      expect([path, res.status]).toEqual([path, 200]);
      expect(text).toContain("A public demo");
      expect(text).not.toMatch(/[0-9a-f]{40}/);
    }
  });

  it("anonymous: an issue or pull request twin answers as a missing repository's, reading nothing", async () => {
    const missing = uniqueId("r");
    for (const kind of ["issue", "pull"] as const) {
      const secret = await get(twins(shown)[kind], anonymous, READS);
      const none = await get(twins(missing)[kind], anonymous, READS);
      expect(shape(secret, shown)).toEqual(shape(none, missing));
      expect([secret.res.status, secret.statements, secret.objects]).toEqual([404, [], []]);
    }
  });
});

describe("private and missing repositories", () => {
  it("answer alike, to anyone without a role, with or without anonymous reads", async () => {
    const stranger = await user();
    const missing = uniqueId("r");
    for (const [who, headers, overrides] of [
      ["anonymous", anonymous, READS],
      ["off", anonymous, {}],
      ["stranger", bearer(stranger.token), {}],
      ["stranger, reads on", bearer(stranger.token), READS],
    ] as const)
      for (const kind of ["repo", "llms", "issue", "pull"] as const) {
        const secret = await get(twins(hidden)[kind], headers, overrides);
        const none = await get(twins(missing)[kind], headers, overrides);
        expect([who, kind, shape(secret, hidden)]).toEqual([who, kind, shape(none, missing)]);
        expect([who, kind, secret.res.status]).toEqual([who, kind, who === "off" ? 401 : 404]);
      }
  });
});

describe("credentials", () => {
  it("answers a request with no credential 401 with the challenge where anonymous reads are off", async () => {
    const { res, text } = await get(twins(shown).repo, anonymous);
    expect(res.status).toBe(401);
    expect(JSON.parse(text)).toMatchObject({ code: "unauthenticated" });
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  it("never takes a credential presented, valid or not, as anonymous", async () => {
    for (const headers of [
      { ...anonymous, Authorization: "Bearer fyrden_pat_not-a-token" },
      { ...anonymous, "X-Fyrden-Session": "1" },
    ]) {
      const { res } = await get(twins(shown).repo, headers, READS);
      expect([headers, res.status]).toEqual([headers, 401]);
    }
  });

  it("keeps Vary and no-store on a twin that fails", async () => {
    const broken = {
      limit: async () => {
        throw new Error("limiter down");
      },
    };
    const { res } = await get(twins(shown).llms, anonymous, {
      ...READS,
      RATE_LIMIT_ANONYMOUS: broken,
    });
    expect([res.status, res.headers.get("Vary"), res.headers.get("Cache-Control")]).toEqual([
      500,
      "Accept",
      "no-store",
    ]);
  });

  it("limits each anonymous address before any storage read", async () => {
    const refuse = { limit: vi.fn(async (_: { key: string }) => ({ success: false })) };
    for (const path of Object.values(twins(shown))) {
      const limited = await get(path, anonymous, { ...READS, RATE_LIMIT_ANONYMOUS: refuse });
      expect([path, limited.res.status, limited.res.headers.get("Cache-Control")]).toEqual([
        path,
        429,
        "no-store",
      ]);
      expect([limited.statements, limited.objects]).toEqual([[], []]);
    }
  });
});

describe("caps", () => {
  it("keeps a code span's own leading and trailing spaces, which CommonMark strips one of", () => {
    expect(codeSpan(" report.txt ")).toBe("`  report.txt  `");
    expect(codeSpan(" lead")).toBe("` lead`");
    expect(codeSpan("   ")).toBe("`   `");
    expect(codeSpan(" \u00a0 ")).toBe("`  \u00a0  `");
    expect(codeSpan("plain")).toBe("`plain`");
    expect(codeSpan(" `tick` ")).toBe("``  `tick`  ``");
  });

  it("cuts a document at its byte cap on a character boundary, the marker within the cap", () => {
    const text = "é".repeat(100);
    // The marker takes 54 bytes of 101: 47 are left, which ends within an "é" (2 bytes each).
    const cut = capBytes(text, 101);
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(101);
    expect(cut.startsWith("é".repeat(23))).toBe(true);
    expect(cut).toContain("Truncated");
    expect(cut).not.toContain("\uFFFD");
    expect(new TextEncoder().encode(capBytes(text, 20)).length).toBeLessThanOrEqual(20);
    expect(capBytes("short", 101)).toBe("short");
  });

  it("caps llms.txt at 128 KiB, saying so, and the twins at their caps", () => {
    expect(LLMS_TXT_MAX_BYTES).toBe(131_072);
    expect(TWIN_MAX_BYTES).toBe(262_144);
    expect(TWIN_COMMENTS).toBe(100);
    const sha = "a".repeat(40);
    const text = llmsText({
      origin: ORIGIN,
      repo: {
        full_name: "o/r",
        owner: "o",
        name: "r",
        description: null,
        default_branch: "main",
        visibility: "public",
      },
      pinned: {
        sha,
        entries: Array.from({ length: 1000 }, (_, i) => ({
          type: "file" as const,
          path: `${"long-name-".repeat(20)}${i}.txt`,
        })),
        more: false,
      },
    });
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(LLMS_TXT_MAX_BYTES);
    expect(text).toContain("Truncated");
  });
});
