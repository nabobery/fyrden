// Anonymous reads of public repositories, where a self-hosted deployment
// turns them on: `FYRDEN_ANONYMOUS_READS` for one repository's summary
// through the API, `FYRDEN_ANONYMOUS_GIT` for git fetch and clone, apart.
// Off, a request with no credential is answered as it always was.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { MemoryWaitTimeoutError } from "@fyrden/adapters-cloudflare/git";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { lsRefsHooks } from "../src/git/advertise.js";
import { fetchPlanHooks } from "../src/git/fetch/plan.js";
import { forgetResolved, resolveRepo } from "../src/repos/directory.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { basic } from "./helpers/git-http.js";
import { callTool } from "./helpers/mcp.js";

const IP = "203.0.113.7";
const READS = { FYRDEN_ANONYMOUS_READS: "on" };
const GIT = { FYRDEN_ANONYMOUS_GIT: "on" };

let owner: Who;
let shown: string;
let hidden: string;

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

/** A request to the app with `overrides` on its env, and the storage it reached. */
async function call(path: string, init: RequestInit = {}, overrides: Record<string, unknown> = {}) {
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
    new Request(`https://fyrden.test${path}`, init),
    { ...env, DIRECTORY: recorded(env.DIRECTORY, statements), REPO: repos, ...overrides } as Env,
    ctx,
  );
  // A fetch's background work settles only once its body is read. `text` is the body for a
  // caller resumed in a repository object's context (`holdSnapshot`), which cannot read `res`.
  const bytes = await streamed.arrayBuffer();
  const res = new Response(bytes, streamed);
  await waitOnExecutionContext(ctx);
  return { res, text: new TextDecoder().decode(bytes), statements, objects };
}

/** `env.REPO` with `method` of each object replaced by `around(inner call)`. */
function aroundMethod<M extends "details" | "publicDetails">(
  method: M,
  around: (inner: () => Promise<unknown>) => Promise<unknown>,
) {
  return new Proxy(env.REPO, {
    get(repos, prop) {
      if (prop === "getByName")
        return (name: string) => {
          const stub = repos.getByName(name);
          return new Proxy(stub, {
            get(target, key) {
              if (key === method) return () => around(() => target[method]());
              return (...args: unknown[]) =>
                (target as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[key]?.(
                  ...args,
                );
            },
          });
        };
      const value = Reflect.get(repos, prop);
      return typeof value === "function" ? value.bind(repos) : value;
    },
  });
}

const anonymous = (headers: Record<string, string> = {}): RequestInit => ({
  headers: { "CF-Connecting-IP": IP, ...headers },
});

const getRepo = (name: string, overrides: Record<string, unknown>, init = anonymous()) =>
  call(`/api/repos/${owner.handle}/${name}`, init, overrides);

const LS_REFS = "0014command=ls-refs\n0017object-format=sha1\n0001000csymrefs\n000bunborn\n0000";
const fetchBody = (want: string) =>
  `0012command=fetch\n0017object-format=sha1\n00010032want ${want}\n0009done\n0000`;
const lsRefsInit = (
  headers: Record<string, string> = { "CF-Connecting-IP": IP },
  body = LS_REFS,
) => ({
  method: "POST",
  headers: {
    ...headers,
    "Content-Type": "application/x-git-upload-pack-request",
    "Git-Protocol": "version=2",
  },
  body,
});
const lsRefs = (
  name: string,
  overrides: Record<string, unknown>,
  headers?: Record<string, string>,
) => call(`/${owner.handle}/${name}.git/git-upload-pack`, lsRefsInit(headers), overrides);
const infoRefs = (name: string, overrides: Record<string, unknown>) =>
  call(
    `/${owner.handle}/${name}.git/info/refs?service=git-upload-pack`,
    anonymous({ "Git-Protocol": "version=2" }),
    overrides,
  );

/** What a response tells apart, with the repository's name taken out. */
async function shape(res: Response, name: string, text?: string) {
  return {
    status: res.status,
    body: (text ?? (await res.text()))
      .replaceAll(name, "<name>")
      .replace(/"request_id":"[^"]*"/, ""),
    headers: [...res.headers.entries()]
      .filter(([key]) => key !== "date" && key !== "x-request-id")
      .map(([key, value]) => `${key}: ${value.replaceAll(name, "<name>")}`)
      .sort(),
  };
}

afterEach(() => {
  delete lsRefsHooks.beforeSnapshot;
  delete lsRefsHooks.beforePeel;
  delete fetchPlanHooks.beforeSnapshot;
  delete fetchPlanHooks.afterSnapshot;
});

type Hold = "beforeSnapshot" | "afterSnapshot" | "beforePeel";

/** Holds the next `hooks[at]` until `release`; `holding` once it is held. */
function holdSnapshot<H extends Partial<Record<Hold, () => Promise<void> | void>>>(
  hooks: H,
  at: Hold & keyof H = "beforeSnapshot",
) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = () => {};
  const holding = new Promise<void>((resolve) => {
    entered = resolve;
  });
  (hooks as Partial<Record<Hold, () => Promise<void>>>)[at] = async () => {
    delete hooks[at];
    entered();
    await held;
  };
  return { holding, release };
}

const makePrivateAndCommit = async (name: string) => {
  const path = `/repos/${owner.handle}/${name}`;
  expect(
    (await api("PUT", `${path}/visibility`, owner.token, { visibility: "private" })).status,
  ).toBe(200);
  expect(
    (
      await api("POST", `${path}/file-commits`, owner.token, {
        branch: "main",
        message: "after",
        changes: [{ path: `${uniqueId("b")}.txt`, content: "b\n" }],
      })
    ).status,
  ).toBe(201);
};

beforeEach(async () => {
  owner = await user();
  const make = async () => {
    const name = uniqueId("r");
    expect((await api("POST", "/user/repos", owner.token, { name })).status).toBe(201);
    expect(
      (
        await api("POST", `/repos/${owner.handle}/${name}/file-commits`, owner.token, {
          branch: "main",
          message: "add",
          changes: [{ path: "a.txt", content: "a\n" }],
        })
      ).status,
    ).toBe(201);
    return name;
  };
  shown = await make();
  hidden = await make();
  expect(
    (
      await api("PUT", `/repos/${owner.handle}/${shown}/visibility`, owner.token, {
        visibility: "public",
      })
    ).status,
  ).toBe(200);
});

describe("anonymous reads", () => {
  it("answers a request with no credential as before while the deployment serves none", async () => {
    const { res } = await getRepo(shown, {});
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthenticated" });
    expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
    const git = await lsRefs(shown, READS);
    expect(git.res.status).toBe(401);
    expect(git.res.headers.get("WWW-Authenticate")).toBe('Basic realm="Fyrden"');
  });

  it("lets anyone read a public repository's summary, not to be stored, and nothing more", async () => {
    const { res } = await getRepo(shown, READS);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toMatchObject({
      full_name: `${owner.handle}/${shown}`,
      visibility: "public",
      source_id: null,
      permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
    });
    for (const path of ["contents/a.txt", "branches/main", "collaborators"]) {
      const other = await call(`/api/repos/${owner.handle}/${shown}/${path}`, anonymous(), READS);
      expect([path, other.res.status]).toEqual([path, 401]);
    }
    expect((await lsRefs(shown, READS)).res.status).toBe(401);
  });

  it("answers a private repository and a missing one alike", async () => {
    const missing = uniqueId("r");
    for (const overrides of [{}, READS, GIT, { ...READS, ...GIT }]) {
      const pairs: [Response, Response][] = [
        [(await getRepo(hidden, overrides)).res, (await getRepo(missing, overrides)).res],
        [(await lsRefs(hidden, overrides)).res, (await lsRefs(missing, overrides)).res],
        [(await infoRefs(hidden, overrides)).res, (await infoRefs(missing, overrides)).res],
      ];
      for (const [secret, none] of pairs)
        expect(await shape(secret, hidden)).toEqual(await shape(none, missing));
    }
    expect((await getRepo(hidden, READS)).res.status).toBe(404);
  });

  it("answers a signed-in stranger the same for a private repository and a missing one", async () => {
    const stranger = await user();
    const missing = uniqueId("r");
    const as = (name: string) => ({
      rest: api("GET", `/repos/${owner.handle}/${name}`, stranger.token),
      git: lsRefs(name, {}, { Authorization: basic(stranger.token), "CF-Connecting-IP": IP }),
      tool: callTool(stranger.token, "get_repo", { owner: owner.handle, repo: name }),
    });
    const secret = as(hidden);
    const none = as(missing);
    expect(await shape(await secret.rest, hidden)).toEqual(await shape(await none.rest, missing));
    expect(await shape((await secret.git).res, hidden)).toEqual(
      await shape((await none.git).res, missing),
    );
    const [secretTool, noneTool] = [await secret.tool, await none.tool];
    expect(secretTool.text?.replaceAll(hidden, "<name>").replace(/"request_id":"[^"]*"/, "")).toBe(
      noneTool.text?.replaceAll(missing, "<name>").replace(/"request_id":"[^"]*"/, ""),
    );
  });

  it("refuses a repository made private on the next request, while the directory cache still says public", async () => {
    expect((await getRepo(shown, READS)).res.status).toBe(200);
    expect((await lsRefs(shown, GIT)).res.status).toBe(200);
    expect(
      (
        await api("PUT", `/repos/${owner.handle}/${shown}/visibility`, owner.token, {
          visibility: "private",
        })
      ).status,
    ).toBe(200);
    await env.DIRECTORY.prepare("UPDATE repos SET visibility = 'public' WHERE name = ?")
      .bind(shown)
      .run();
    expect((await resolveRepo(env, owner.handle, shown))?.visibility).toBe("public");
    expect((await getRepo(shown, READS)).res.status).toBe(404);
    expect((await lsRefs(shown, GIT)).res.status).toBe(401);
  });

  it("serves git fetch and clone only where the deployment serves anonymous git, apart from the API", async () => {
    const fetched = await lsRefs(shown, GIT);
    expect(fetched.res.status).toBe(200);
    expect(await fetched.res.text()).toContain("refs/heads/main");
    expect((await infoRefs(shown, GIT)).res.status).toBe(200);
    expect((await getRepo(shown, GIT)).res.status).toBe(401);
    expect((await lsRefs(shown, READS)).res.status).toBe(401);
  });

  it("refuses an anonymous fetch already under way once the repository is made private", async () => {
    const ls = holdSnapshot(lsRefsHooks);
    const listing = lsRefs(shown, GIT);
    await ls.holding;
    const branch = await json<{ commit: { sha: string } }>(
      api("GET", `/repos/${owner.handle}/${shown}/branches/main`, owner.token),
    );
    await makePrivateAndCommit(shown);
    ls.release();
    const listed = (await listing).res;
    expect(listed.status).toBe(401);
    expect(listed.headers.get("WWW-Authenticate")).toBe('Basic realm="Fyrden"');
    expect(listed.headers.get("Cache-Control")).toBe("no-store");

    expect(
      (
        await api("PUT", `/repos/${owner.handle}/${shown}/visibility`, owner.token, {
          visibility: "public",
        })
      ).status,
    ).toBe(200);
    const plan = holdSnapshot(fetchPlanHooks);
    const fetching = call(
      `/${owner.handle}/${shown}.git/git-upload-pack`,
      lsRefsInit(undefined, fetchBody(branch.body.commit.sha)),
      GIT,
    );
    await plan.holding;
    await makePrivateAndCommit(shown);
    plan.release();
    const fetched = (await fetching).res;
    expect(fetched.status).toBe(401);
    expect(fetched.headers.get("Cache-Control")).toBe("no-store");
  });

  it("refuses an anonymous fetch whose repository is made private while it negotiates", async () => {
    const branch = await json<{ commit: { sha: string } }>(
      api("GET", `/repos/${owner.handle}/${shown}/branches/main`, owner.token),
    );
    const plan = holdSnapshot(fetchPlanHooks, "afterSnapshot");
    const fetching = call(
      `/${owner.handle}/${shown}.git/git-upload-pack`,
      lsRefsInit(undefined, fetchBody(branch.body.commit.sha)),
      GIT,
    );
    await plan.holding;
    const flipped = await api("PUT", `/repos/${owner.handle}/${shown}/visibility`, owner.token, {
      visibility: "private",
    });
    expect(flipped.status).toBe(200);
    plan.release();
    const fetched = (await fetching).res;
    expect([fetched.status, fetched.headers.get("WWW-Authenticate")]).toEqual([
      401,
      'Basic realm="Fyrden"',
    ]);
  });

  it("refuses an anonymous fetch whose repository is made private and public again while it negotiates", async () => {
    const branch = await json<{ commit: { sha: string } }>(
      api("GET", `/repos/${owner.handle}/${shown}/branches/main`, owner.token),
    );
    const plan = holdSnapshot(fetchPlanHooks, "afterSnapshot");
    const fetching = call(
      `/${owner.handle}/${shown}.git/git-upload-pack`,
      lsRefsInit(undefined, fetchBody(branch.body.commit.sha)),
      GIT,
    );
    await plan.holding;
    for (const visibility of ["private", "public"])
      expect(
        (
          await api("PUT", `/repos/${owner.handle}/${shown}/visibility`, owner.token, {
            visibility,
          })
        ).status,
      ).toBe(200);
    plan.release();
    expect((await fetching).res.status).toBe(401);
  });

  it("lists no ref of an anonymous ls-refs whose repository is made private, written to and public again after it was let in", async () => {
    const path = `/repos/${owner.handle}/${shown}`;
    const visibility = async (to: string) =>
      expect((await api("PUT", `${path}/visibility`, owner.token, { visibility: to })).status).toBe(
        200,
      );
    let flipped = false;
    const roundTrip = aroundMethod("publicDetails", async (publicDetails) => {
      const admitted = await publicDetails();
      if (flipped) return admitted;
      flipped = true;
      await visibility("private");
      const main = await json<{ commit: { sha: string } }>(
        api("GET", `${path}/branches/main`, owner.token),
      );
      expect(
        (
          await api("POST", `${path}/git/refs`, owner.token, {
            ref: "refs/heads/written-while-private",
            sha: main.body.commit.sha,
          })
        ).status,
      ).toBe(201);
      await visibility("public");
      return admitted;
    });
    const { res } = await lsRefs(shown, { ...GIT, REPO: roundTrip });
    expect(flipped).toBe(true);
    const text = await res.text();
    expect([res.status, text.includes("written-while-private")]).toEqual([401, false]);
    expect((await lsRefs(shown, GIT)).res.status).toBe(200);
  });

  it("counts no star given after the repository was made private", async () => {
    const starring = aroundMethod("publicDetails", async (publicDetails) => {
      const shownNow = await publicDetails();
      await api("PUT", `/repos/${owner.handle}/${shown}/visibility`, owner.token, {
        visibility: "private",
      });
      await api("PUT", `/user/starred/${owner.handle}/${shown}`, owner.token);
      return shownNow;
    });
    const res = (await getRepo(shown, { ...READS, REPO: starring })).res;
    expect(res.status).toBe(200);
    expect((await res.json()) as { stargazers_count: number }).toMatchObject({
      stargazers_count: 0,
    });
  });

  it("answers a private repository and a missing one alike when the repository object fails", async () => {
    const both = { ...READS, ...GIT };
    const failing = new Proxy(env.REPO, {
      get(inner, prop) {
        if (prop === "getByName")
          return () => ({
            publicDetails: () => Promise.reject(new Error("object unavailable")),
          });
        const value = Reflect.get(inner, prop);
        return typeof value === "function" ? value.bind(inner) : value;
      },
    });
    const missing = uniqueId("r");
    for (const ask of [
      (name: string) => getRepo(name, { ...both, REPO: failing }),
      (name: string) => lsRefs(name, { ...both, REPO: failing }),
    ]) {
      const secret = await shape((await ask(hidden)).res, hidden);
      expect(secret).toEqual(await shape((await ask(missing)).res, missing));
      expect(secret.headers).toContain("cache-control: no-store");
    }
  });

  /** `env.DIRECTORY` whose `method` throws, as a D1 that cannot answer does. */
  const directoryFailing = (method: "withSession" | "prepare") =>
    new Proxy(env.DIRECTORY, {
      get(inner, prop) {
        if (prop === method)
          return () => {
            throw new Error("D1 unavailable");
          };
        const value = Reflect.get(inner, prop);
        return typeof value === "function" ? value.bind(inner) : value;
      },
    });

  it("answers a repository whose directory lookup fails as for a missing one", async () => {
    const both = { ...READS, ...GIT };
    const missing = uniqueId("r");
    for (const ask of [
      (name: string, o: Record<string, unknown>) => getRepo(name, { ...both, ...o }),
      (name: string, o: Record<string, unknown>) => lsRefs(name, { ...both, ...o }),
    ]) {
      forgetResolved(owner.handle, shown);
      const failed = await shape(
        (await ask(shown, { DIRECTORY: directoryFailing("withSession") })).res,
        shown,
      );
      expect(failed).toEqual(await shape((await ask(missing, {})).res, missing));
    }
  });

  it("answers a repository whose star count fails as for a missing one", async () => {
    const missing = uniqueId("r");
    const failed = await shape(
      (await getRepo(shown, { ...READS, DIRECTORY: directoryFailing("prepare") })).res,
      shown,
    );
    expect(failed).toEqual(await shape((await getRepo(missing, READS)).res, missing));
  });

  it.each([
    { caller: "an anonymous", status: 401, signedIn: false },
    { caller: "a signed-in", status: 404, signedIn: true },
  ])(
    "refuses $caller fetch whose memory wait runs out after the repository is made private",
    async ({ status, signedIn }) => {
      const stranger = await user();
      const branch = await json<{ commit: { sha: string } }>(
        api("GET", `/repos/${owner.handle}/${shown}/branches/main`, owner.token),
      );
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = () => {};
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      // The plan's wait for memory, held until the repository is private, then out of time.
      fetchPlanHooks.beforeSnapshot = async () => {
        delete fetchPlanHooks.beforeSnapshot;
        entered();
        await held;
        throw new MemoryWaitTimeoutError(1024, 60_000);
      };
      const fetching = call(
        `/${owner.handle}/${shown}.git/git-upload-pack`,
        lsRefsInit(
          signedIn
            ? { "CF-Connecting-IP": IP, Authorization: basic(stranger.token) }
            : { "CF-Connecting-IP": IP },
          fetchBody(branch.body.commit.sha),
        ),
        GIT,
      );
      await waiting;
      await makePrivateAndCommit(shown);
      release();
      expect((await fetching).res.status).toBe(status);
    },
  );

  it.each([
    { caller: "an anonymous", status: 401, signedIn: false },
    { caller: "a signed-in", status: 404, signedIn: true },
  ])(
    "refuses $caller ls-refs whose repository is made private while its tags are peeled",
    async ({ status, signedIn }) => {
      const stranger = await user();
      const peel = holdSnapshot(lsRefsHooks, "beforePeel");
      const body = "0014command=ls-refs\n0017object-format=sha1\n00010009peel\n000csymrefs\n0000";
      const listing = call(
        `/${owner.handle}/${shown}.git/git-upload-pack`,
        lsRefsInit(
          signedIn
            ? { "CF-Connecting-IP": IP, Authorization: basic(stranger.token) }
            : { "CF-Connecting-IP": IP },
          body,
        ),
        GIT,
      );
      await peel.holding;
      await makePrivateAndCommit(shown);
      peel.release();
      expect((await listing).res.status).toBe(status);
    },
  );

  it("answers an anonymous fetch whose repository object fails as for a missing repository", async () => {
    const branch = await json<{ commit: { sha: string } }>(
      api("GET", `/repos/${owner.handle}/${shown}/branches/main`, owner.token),
    );
    const missing = uniqueId("r");
    for (const [method, body] of [
      ["lsRefs", LS_REFS],
      ["planFetch", fetchBody(branch.body.commit.sha)],
    ] as const) {
      const failing = new Proxy(env.REPO, {
        get(repos, prop) {
          if (prop === "getByName")
            return (name: string) => {
              const stub = repos.getByName(name);
              return new Proxy(stub, {
                get(target, key) {
                  if (key === "then") return undefined;
                  if (key === method)
                    return () => Promise.reject(new Error("the repository object is unavailable"));
                  return (...args: unknown[]) =>
                    (target as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[
                      key
                    ]?.(...args);
                },
              });
            };
          const value = Reflect.get(repos, prop);
          return typeof value === "function" ? value.bind(repos) : value;
        },
      });
      const ask = (name: string) =>
        call(`/${owner.handle}/${name}.git/git-upload-pack`, lsRefsInit(undefined, body), {
          ...GIT,
          REPO: failing,
        });
      const failed = await ask(shown);
      expect(await shape(failed.res, shown, failed.text)).toEqual(
        await shape((await ask(missing)).res, missing),
      );
    }
  });

  it("never stores an anonymous answer, nor serves a HEAD", async () => {
    const both = { ...READS, ...GIT };
    const answers = [
      (await getRepo(shown, both)).res,
      (await getRepo(hidden, both)).res,
      (await lsRefs(shown, both)).res,
      (await lsRefs(hidden, both)).res,
      (await infoRefs(shown, both)).res,
      (await infoRefs(hidden, both)).res,
    ];
    expect(answers.map((res) => [res.status, res.headers.get("Cache-Control")])).toEqual([
      [200, "no-store"],
      [404, "no-store"],
      [200, "no-store"],
      [401, "no-store"],
      [200, "no-store"],
      [401, "no-store"],
    ]);
    for (const prefix of ["/api", "/api/v3"]) {
      const head = await call(
        `${prefix}/repos/${owner.handle}/${shown}`,
        { method: "HEAD", ...anonymous() },
        both,
      );
      expect([prefix, head.res.status]).toEqual([prefix, 401]);
    }
    const discovery = await call(
      `/${owner.handle}/${shown}.git/info/refs?service=git-upload-pack`,
      { method: "HEAD", ...anonymous({ "Git-Protocol": "version=2" }) },
      both,
    );
    expect([discovery.res.status, discovery.objects]).toEqual([401, []]);
  });

  it("never takes a credential presented, valid or not, as anonymous", async () => {
    const both = { ...READS, ...GIT };
    for (const headers of [
      { Authorization: "Bearer fyrden_pat_not-a-token" },
      { Authorization: "Basic !!!" },
      { "X-Fyrden-Session": "1" },
    ]) {
      const rest = await getRepo(shown, both, anonymous(headers));
      expect([headers, rest.res.status]).toEqual([headers, 401]);
    }
    for (const headers of [
      { Authorization: basic("fyrden_pat_not-a-token") },
      { Authorization: "Basic !!!" },
      { Authorization: "Unknown scheme" },
      { "X-Fyrden-Session": "0" },
    ]) {
      const listed = await lsRefs(shown, both, { "CF-Connecting-IP": IP, ...headers });
      const discovered = await call(
        `/${owner.handle}/${shown}.git/info/refs?service=git-upload-pack`,
        anonymous({ "Git-Protocol": "version=2", ...headers }),
        both,
      );
      expect([headers, listed.res.status, discovered.res.status]).toEqual([headers, 401, 401]);
    }
  });

  it("limits each address before any storage read, and serves none without an address", async () => {
    const refuse = { limit: vi.fn(async (_: { key: string }) => ({ success: false })) };
    const limited = { ...READS, ...GIT, RATE_LIMIT_ANONYMOUS: refuse };
    const rest = await getRepo(shown, limited);
    expect([rest.res.status, rest.res.headers.get("Cache-Control")]).toEqual([429, "no-store"]);
    expect([rest.statements, rest.objects]).toEqual([[], []]);
    const git = await lsRefs(shown, limited);
    expect([git.res.status, git.res.headers.get("Cache-Control")]).toEqual([429, "no-store"]);
    expect([git.statements, git.objects]).toEqual([[], []]);
    const admitted = await getRepo(shown, { ...READS, ...GIT });
    expect(admitted.statements.length).toBeGreaterThan(0);
    expect(refuse.limit.mock.calls.map(([{ key }]) => key)).toEqual([IP, IP]);

    const noAddress = await getRepo(shown, { ...READS, ...GIT }, {});
    expect(noAddress.res.status).toBe(401);
    expect((await lsRefs(shown, { ...READS, ...GIT }, {})).res.status).toBe(401);
  });

  it("keeps MCP for callers with a credential, but for get_repo (mcp.anonymous.test.ts)", async () => {
    const res = await call(
      "/mcp",
      {
        method: "POST",
        headers: {
          "CF-Connecting-IP": IP,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: { uri: `fyrden://repos/${owner.handle}/${shown}/files/a.txt` },
        }),
      },
      { ...READS, ...GIT },
    );
    expect([res.res.status, res.res.headers.get("Cache-Control")]).toEqual([401, "no-store"]);
  });
});
