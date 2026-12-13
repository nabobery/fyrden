import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getOrgExport } from "@fyrden/api-contract";
import { exportPaths, parseExportLine, parseExportManifest } from "@fyrden/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportDeploymentId } from "../src/accounts/exports.js";
import type { OrgDO } from "../src/do/OrgDO.js";
import { EXPORT_PUT_LIMITS } from "../src/do/org/export-objects.js";
import { pageLinks } from "../src/rest/links.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";
import { drive, type OrgStub, seed } from "./helpers/org-exports.js";
import { principalWithToken, scopedToken } from "./helpers/principals.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Started = { id: string; state: string; url: string };
type Status = {
  id: string;
  state: string;
  requested_by: string | null;
  created_at: number;
  updated_at: number;
  failure_reason: string | null;
  counts: { repositories: number; kept: number; excluded: number; pending: number };
  totals: { assets: number } | null;
  eligibility: { plan: string; eligible: boolean }[] | null;
  archive_url: string | null;
  total_count: number;
  repositories: { id: string; outcome: string | null; reason: string | null }[];
};

function post(path: string, token: string, key: string) {
  return exports.default.fetch(`${ORIGIN}/api${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Idempotency-Key": key,
    },
    body: "{}",
  });
}

function get(
  url: string,
  token: string,
  headers: Record<string, string> = {},
  method: "GET" | "HEAD" = "GET",
) {
  return exports.default.fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...headers },
  });
}

const exportRows = (stub: OrgStub) =>
  runInDurableObject(
    stub,
    (_, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM exports").one().n,
  );

async function started(s: { org: { login: string }; owner: Who }) {
  const res = await json<Started>(api("POST", `/orgs/${s.org.login}/exports`, s.owner.token, {}));
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  return res.body;
}

async function published() {
  const s = await seed();
  const start = await started(s);
  await drive(s.stub, start.id);
  const status = await json<Status>(get(start.url, s.owner.token));
  expect(status.body.state).toBe("published");
  return { ...s, exportId: start.id, status: status.body };
}

describe("starting an organization's export", () => {
  it("answers its id and status URL once, for the same idempotency key", async () => {
    const s = await seed();
    const key = crypto.randomUUID();
    const first = await json<Started>(post(`/orgs/${s.org.login}/exports`, s.owner.token, key));
    expect(first.status).toBe(202);
    expect(first.body).toEqual({
      id: expect.stringMatching(/^[0-9A-Z]{26}$/),
      state: "running",
      url: `${ORIGIN}/api/orgs/${s.org.login}/exports/${first.body.id}`,
    });
    const again = await json<Started>(post(`/orgs/${s.org.login}/exports`, s.owner.token, key));
    expect(again).toEqual(first);
    expect(await exportRows(s.stub)).toBe(1);
  });

  it("names the deployment by its public host name, without a port", () => {
    expect(
      [
        [{ FYRDEN_PUBLIC_ORIGIN: "https://fyrden.example:8443" }, "http://127.0.0.1:8787"],
        [{}, "http://127.0.0.1:8787"],
        [{}, "https://fyrden.test"],
      ].map(([env, origin]) => exportDeploymentId(env as object, origin as string)),
    ).toEqual(["fyrden.example", "127.0.0.1", "fyrden.test"]);
  });

  it("starts no second export when a start whose arming failed is sent again, with its key or another", async () => {
    const s = await seed();
    const key = crypto.randomUUID();
    const restore = await runInDurableObject(s.stub, async (_, state) => {
      await state.storage.deleteAlarm();
      const setAlarm = state.storage.setAlarm;
      state.storage.setAlarm = () => Promise.reject(new Error("arming failed"));
      return () => {
        state.storage.setAlarm = setAlarm;
      };
    });
    const failed = await post(`/orgs/${s.org.login}/exports`, s.owner.token, key);
    await runInDurableObject(s.stub, () => restore());
    expect(failed.status).toBe(500);
    const again = await json<{ code: string }>(
      post(`/orgs/${s.org.login}/exports`, s.owner.token, key),
    );
    expect(again).toMatchObject({ status: 409, body: { code: "idempotent_outcome_unknown" } });
    const other = await json<{ code: string }>(
      post(`/orgs/${s.org.login}/exports`, s.owner.token, crypto.randomUUID()),
    );
    expect(other).toMatchObject({ status: 409, body: { code: "export_running" } });
    expect(await exportRows(s.stub)).toBe(1);
    expect(await runInDurableObject(s.stub, (_, state) => state.storage.getAlarm())).not.toBeNull();
  });

  it("refuses a start while an export runs though arming the running export's alarm failed, and takes its key later", async () => {
    const s = await seed();
    const first = await started(s);
    const key = crypto.randomUUID();
    const restore = await runInDurableObject(s.stub, async (_, state) => {
      await state.storage.deleteAlarm();
      const setAlarm = state.storage.setAlarm;
      state.storage.setAlarm = () => Promise.reject(new Error("arming failed"));
      return () => {
        state.storage.setAlarm = setAlarm;
      };
    });
    const refused = await json<{ code: string }>(
      post(`/orgs/${s.org.login}/exports`, s.owner.token, key),
    );
    await runInDurableObject(s.stub, () => restore());
    expect(refused).toMatchObject({ status: 409, body: { code: "export_running" } });
    await drive(s.stub, first.id);
    const taken = await json<Started>(post(`/orgs/${s.org.login}/exports`, s.owner.token, key));
    expect(taken.status).toBe(202);
    expect(taken.body.id).not.toBe(first.id);
  });

  it("takes a start refused while another export ran when it is sent again with its key", async () => {
    const s = await seed();
    const first = await started(s);
    const key = crypto.randomUUID();
    const refused = await post(`/orgs/${s.org.login}/exports`, s.owner.token, key);
    expect(refused.status).toBe(409);
    await drive(s.stub, first.id);
    const taken = await json<Started>(post(`/orgs/${s.org.login}/exports`, s.owner.token, key));
    expect(taken.status).toBe(202);
    expect(taken.body.id).not.toBe(first.id);
  });

  it("refuses a start while an export runs, with another key or none", async () => {
    const s = await seed();
    const first = await started(s);
    const refused = await json<{ code: string; detail: string }>(
      api("POST", `/orgs/${s.org.login}/exports`, s.owner.token, {}),
    );
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("export_running");
    expect(refused.body.detail).toContain(first.id);
    expect(await exportRows(s.stub)).toBe(1);
    await drive(s.stub, first.id);
    const next = await started(s);
    expect(next.id).not.toBe(first.id);
  });

  it.each([
    ["removed", 404, "org_not_found"],
    ["demoted", 403, "forbidden"],
  ] as const)("refuses an owner %s after the Worker check", async (change, status, code) => {
    const s = await seed();
    const other = await user();
    const actor = { principalId: s.owner.principalId };
    const member = { id: other.principalId, handle: other.handle };
    expect((await s.stub.setMember(actor, member, "owner")).ok).toBe(true);
    const restore = await runInDurableObject(s.stub, (i: OrgDO, state) => {
      const start = i.exports.start.bind(i.exports);
      const spy = vi.spyOn(i.exports, "start").mockImplementationOnce((input) => {
        state.storage.sql.exec(
          change === "removed"
            ? "DELETE FROM members WHERE principal_id = ?"
            : "UPDATE members SET role = 'member' WHERE principal_id = ?",
          member.id,
        );
        return start(input);
      });
      return () => spy.mockRestore();
    });
    try {
      const res = await json(api("POST", `/orgs/${s.org.login}/exports`, other.token, {}));
      expect(res).toMatchObject({ status, body: { code } });
    } finally {
      await runInDurableObject(s.stub, () => restore());
    }
    expect(await s.stub.accountRole(member.id)).toBe(change === "removed" ? null : "member");
    expect(await exportRows(s.stub)).toBe(0);
    const current = await started(s);
    expect(current.state).toBe("running");
    expect(
      await s.stub.startExport({ deploymentId: "test-deployment", requestedBy: member.id }),
    ).toEqual({ ok: false, code });
  });

  it("is refused to a member who is not an owner", async () => {
    const s = await seed();
    const member = await principalWithToken("user");
    const handle = member.principalId.toLowerCase().replace("_", "-");
    const added = await api("PUT", `/orgs/${s.org.login}/memberships/${handle}`, s.owner.token, {
      role: "member",
    });
    expect(added.status).toBeLessThan(300);
    const res = await json<{ code: string }>(
      api("POST", `/orgs/${s.org.login}/exports`, member.token, {}),
    );
    expect(res).toMatchObject({ status: 403, body: { code: "forbidden" } });
    expect(await exportRows(s.stub)).toBe(0);
  });
});

describe("an organization's export's status", () => {
  it("answers its state, counts and times, and once published its totals, eligibility and archive URL", async () => {
    const s = await seed();
    const start = await started(s);
    const running = await json<Status>(get(start.url, s.owner.token));
    expect(running.status).toBe(200);
    expect(running.body).toMatchObject({
      state: "running",
      requested_by: s.owner.principalId,
      failure_reason: null,
      totals: null,
      eligibility: null,
      archive_url: null,
    });
    await drive(s.stub, start.id);
    const res = await get(start.url, s.owner.token);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const text = await res.text();
    const status = JSON.parse(text) as Status;
    expect(status).toMatchObject({
      state: "published",
      counts: { repositories: 2, kept: 2, excluded: 0, pending: 0 },
      totals: { assets: 1 },
      archive_url: `${start.url}/archive/`,
      total_count: 2,
    });
    expect(status.eligibility?.map((p) => p.plan)).toEqual(["free", "paid"]);
    expect(status.updated_at).toBeGreaterThanOrEqual(status.created_at);
    expect(status.repositories.map((r) => r.id).sort()).toEqual([s.rich.id, s.plain.id].sort());
    // No bucket key, and no attempt's id, is shown.
    expect(text).not.toContain("org-exports/");
    expect(text).not.toContain(`${start.id}.`);
  });

  it("answers a failed export's reason without a bucket key", async () => {
    const s = await seed();
    const was = EXPORT_PUT_LIMITS.singlePartBytes;
    EXPORT_PUT_LIMITS.singlePartBytes = 100;
    try {
      const start = await started(s);
      await drive(s.stub, start.id);
      const res = await get(start.url, s.owner.token);
      const text = await res.text();
      const status = JSON.parse(text) as Status;
      expect(status.state).toBe("failed");
      expect(status.failure_reason).toContain("single-part put");
      expect(status.archive_url).toBeNull();
      expect(text).not.toContain("org-exports/");
      expect(text).not.toContain(s.org.id);
    } finally {
      EXPORT_PUT_LIMITS.singlePartBytes = was;
    }
  });

  it("reads an export published before its eligibility was recorded, with none", async () => {
    const s = await seed();
    const start = await started(s);
    await drive(s.stub, start.id);
    await runInDurableObject(s.stub, (_, state) => {
      const { summary } = state.storage.sql
        .exec<{ summary: string }>("SELECT summary FROM exports WHERE export_id = ?", start.id)
        .one();
      const { repos, totals } = JSON.parse(summary) as { repos: number; totals: unknown };
      state.storage.sql.exec(
        "UPDATE exports SET summary = ? WHERE export_id = ?",
        JSON.stringify({ repos, totals }),
        start.id,
      );
    });
    const res = await json<Status>(get(start.url, s.owner.token));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: "published", eligibility: null });
    expect(res.body.totals).toEqual(expect.objectContaining({ assets: expect.any(Number) }));
  });

  it("pages its repositories, linking the next page", async () => {
    const s = await seed();
    const start = await started(s);
    await drive(s.stub, start.id);
    const first = await get(`${start.url}?per_page=1`, s.owner.token);
    expect(first.headers.get("Link")).toContain('rel="next"');
    const page1 = (await first.json()) as Status;
    const page2 = (await (
      await get(`${start.url}?per_page=1&page=2`, s.owner.token)
    ).json()) as Status;
    expect([...page1.repositories, ...page2.repositories].map((r) => r.id)).toEqual(
      [s.rich.id, s.plain.id].sort(),
    );
    expect(page2.total_count).toBe(2);
  });

  it("takes every page its links name, a page a repository of any number of them", async () => {
    for (const total of [1_001, 100_000, 1_000_000]) {
      const url = new URL(`${ORIGIN}/api/orgs/acme/exports/01J0000000000000000000CHEC?per_page=1`);
      const last = /<([^>]+)>; rel="last"/.exec(pageLinks(url, 1, 1, total) ?? "")?.[1] as string;
      const query = Object.fromEntries(new URL(last).searchParams);
      expect(
        getOrgExport.input.safeParse({
          org: "acme",
          export_id: "01J0000000000000000000CHEC",
          ...query,
        }).success,
        String(total),
      ).toBe(true);
      expect(query.page).toBe(String(total));
    }
    const s = await seed();
    const start = await started(s);
    expect((await get(`${start.url}?page=1e300`, s.owner.token)).status).toBe(422);
    for (const query of ["per_page=1&page=1001", `per_page=100&page=${Number.MAX_SAFE_INTEGER}`]) {
      const past = await json<Status>(get(`${start.url}?${query}`, s.owner.token));
      expect(past.status, query).toBe(200);
      expect(past.body.repositories, query).toEqual([]);
    }
  });

  it("answers 404 for an export the organization does not have", async () => {
    const s = await seed();
    const other = await seed();
    const start = await started(other);
    const res = await json<{ code: string }>(
      api("GET", `/orgs/${s.org.login}/exports/${start.id}`, s.owner.token),
    );
    // Another organization's export, by its id under this one.
    expect(res).toMatchObject({ status: 404, body: { code: "export_not_found" } });
    const own = await json<{ code: string }>(
      api("GET", `/orgs/${other.org.login}/exports/01J00000000000000000000000`, other.owner.token),
    );
    expect(own).toMatchObject({ status: 404, body: { code: "export_not_found" } });
  });
});

describe("downloading an organization's export", () => {
  it("streams each file the archive names, which match the manifest's lengths and digests", async () => {
    const p = await published();
    const base = p.status.archive_url as string;
    const res = await get(`${base}manifest.json`, p.owner.token);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    const manifestText = await res.text();
    const manifest = parseExportManifest(manifestText);
    if (!manifest.ok) throw new Error(manifest.error.message);
    const digest = async (bytes: ArrayBuffer) =>
      [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    expect(res.headers.get("ETag")).toBe(
      `"${await digest(new TextEncoder().encode(manifestText).buffer as ArrayBuffer)}"`,
    );
    const fetched = async (path: string, d: { bytes: number; sha256: string }) => {
      const file = await get(`${base}${path}`, p.owner.token);
      expect(file.status, path).toBe(200);
      expect(file.headers.get("Content-Length"), path).toBe(String(d.bytes));
      const bytes = await file.arrayBuffer();
      expect(bytes.byteLength, path).toBe(d.bytes);
      expect(await digest(bytes), path).toBe(d.sha256);
      return new TextDecoder().decode(bytes);
    };
    await fetched(manifest.value.principals.path, manifest.value.principals);
    const repos = await fetched(manifest.value.repos.path, manifest.value.repos);
    for (const line of repos.split("\n").filter(Boolean)) {
      const entry = parseExportLine("repoEntry", line);
      if (!entry.ok) throw new Error(entry.error.message);
      for (const d of Object.values(entry.value.files)) await fetched(d.path, d);
      await fetched(entry.value.git.missingObjects.path, entry.value.git.missingObjects);
      if (entry.value.git.bundle)
        await fetched(entry.value.git.bundle.path, entry.value.git.bundle);
    }
  });

  it("answers a range and a matching ETag as a download does", async () => {
    const p = await published();
    const url = `${p.status.archive_url}manifest.json`;
    const whole = await get(url, p.owner.token);
    const etag = whole.headers.get("ETag") as string;
    const text = await whole.text();
    const ranged = await get(url, p.owner.token, { Range: "bytes=0-9" });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("Content-Range")).toBe(`bytes 0-9/${text.length}`);
    expect(await ranged.text()).toBe(text.slice(0, 10));
    const unchanged = await get(url, p.owner.token, { "If-None-Match": etag });
    expect(unchanged.status).toBe(304);
  });

  it("reads a file from R2 only on the condition of its published etag, with the range asked", async () => {
    const p = await published();
    const url = `${p.status.archive_url}manifest.json`;
    const key = `org-exports/${p.org.id}/${p.exportId}/manifest.json`;
    const etag = (await env.ASSETS.head(key))?.etag;
    const read = vi.spyOn(env.ASSETS, "get");
    expect((await get(url, p.owner.token)).status).toBe(200);
    expect((await get(url, p.owner.token, { Range: "bytes=2-5" })).status).toBe(206);
    expect(read.mock.calls).toEqual([
      [key, { onlyIf: { etagMatches: etag } }],
      [key, { onlyIf: { etagMatches: etag }, range: { offset: 2, length: 4 } }],
    ]);
  });

  it("answers 412 and 416 for an unchanged file", async () => {
    const p = await published();
    const url = `${p.status.archive_url}manifest.json`;
    const failed = await get(url, p.owner.token, { "If-Match": '"another"' });
    const unsatisfiable = await get(url, p.owner.token, { Range: "bytes=1000000-" });
    expect([failed.status, unsatisfiable.status]).toEqual([412, 416]);
    expect(unsatisfiable.headers.get("Content-Range")).toMatch(/^bytes \*\/\d+$/);
  });

  it("refuses another organization's export by its id under the caller's organization, saying nothing of it", async () => {
    const own = await published();
    const other = await published();
    const res = await get(
      `${ORIGIN}/api/orgs/${own.org.login}/exports/${other.exportId}/archive/manifest.json`,
      own.owner.token,
    );
    const text = await res.text();
    expect(res.status).toBe(404);
    expect((JSON.parse(text) as { code: string }).code).toBe("export_not_found");
    for (const leaked of [other.org.id, other.org.login, "org-exports/", "sha256"])
      expect(text, leaked).not.toContain(leaked);
  });

  it("asks that no proxy transform a download, whole, ranged, unchanged or by HEAD", async () => {
    const p = await published();
    const url = `${p.status.archive_url}manifest.json`;
    const etag = (await get(url, p.owner.token)).headers.get("ETag") as string;
    const answers = [
      await get(url, p.owner.token),
      await get(url, p.owner.token, { Range: "bytes=0-9" }),
      await get(url, p.owner.token, { "If-None-Match": etag }),
      await get(url, p.owner.token, {}, "HEAD"),
    ];
    expect(answers.map((res) => [res.status, res.headers.get("Cache-Control")])).toEqual([
      [200, "private, no-store, no-transform"],
      [206, "private, no-store, no-transform"],
      [304, "private, no-store, no-transform"],
      [200, "private, no-store, no-transform"],
    ]);
  });

  it("asks that no answer of the archive route be stored or transformed, a refusal included", async () => {
    const p = await published();
    const url = `${p.status.archive_url}manifest.json`;
    const stranger = await principalWithToken("user");
    const agent = await principalWithToken("agent", "pat", { owner: p.owner.principalId });
    const s = await seed();
    const unpublished = (await started(s)).url;
    const answers = [
      await exports.default.fetch(url),
      await get(url, stranger.token),
      await get(url, agent.token),
      await get(`${p.status.archive_url}stray.txt`, p.owner.token),
      await get(`${unpublished}/archive/manifest.json`, s.owner.token),
      await get(url, p.owner.token, { "If-Match": '"another"' }),
      await get(url, p.owner.token, { Range: "bytes=1000000-" }),
    ];
    vi.spyOn(env.RATE_LIMIT_READ, "limit").mockResolvedValue({ success: false });
    answers.push(await get(url, p.owner.token));
    expect(answers.map((res) => [res.status, res.headers.get("Cache-Control")])).toEqual(
      [401, 404, 403, 404, 409, 412, 416, 429].map((status) => [
        status,
        "private, no-store, no-transform",
      ]),
    );
  });

  it("sends a whole file through a stream fixed at its recorded length", async () => {
    const p = await published();
    const fixed = vi.spyOn(
      globalThis as unknown as { FixedLengthStream: typeof FixedLengthStream },
      "FixedLengthStream",
    );
    const res = await get(`${p.status.archive_url}manifest.json`, p.owner.token);
    const length = (await res.arrayBuffer()).byteLength;
    expect(res.headers.get("Content-Length")).toBe(String(length));
    expect(fixed.mock.calls).toEqual([[length]]);
  });

  describe("of a file changed or gone after publication", () => {
    async function changed(change: (key: string, bytes: Uint8Array) => Promise<void>) {
      const p = await published();
      const url = `${p.status.archive_url}manifest.json`;
      const whole = await get(url, p.owner.token);
      expect(whole.status).toBe(200);
      const etag = whole.headers.get("ETag") as string;
      const bytes = new Uint8Array(await whole.arrayBuffer());
      await change(`org-exports/${p.org.id}/${p.exportId}/manifest.json`, bytes);
      const answers = [
        await get(url, p.owner.token),
        await get(url, p.owner.token, {}, "HEAD"),
        await get(url, p.owner.token, { "If-None-Match": etag }),
        await get(url, p.owner.token, { Range: "bytes=0-3" }),
        await get(url, p.owner.token, { "If-Match": '"another"' }),
        await get(url, p.owner.token, { Range: "bytes=1000000-" }),
      ];
      return Promise.all(
        answers.map(async (res) => ({
          status: res.status,
          code:
            res.status === 409 && res.body ? ((await res.json()) as { code: string }).code : null,
        })),
      );
    }
    const refusedGet = { status: 409, code: "archive_changed" };
    const refusedHead = { status: 409, code: null };

    it("refuses one replaced by the same number of other bytes", async () => {
      expect(
        await changed(async (key, bytes) => {
          await env.ASSETS.put(
            key,
            bytes.map((b) => (b === 0x7b ? 0x5b : b)),
          );
        }),
      ).toEqual([refusedGet, refusedHead, refusedGet, refusedGet, refusedGet, refusedGet]);
    });

    it("refuses one deleted", async () => {
      expect(await changed((key) => env.ASSETS.delete(key))).toEqual([
        refusedGet,
        refusedHead,
        refusedGet,
        refusedGet,
        refusedGet,
        refusedGet,
      ]);
    });

    it("refuses other bytes R2 answers with a body despite the read's condition", async () => {
      const p = await published();
      const url = `${p.status.archive_url}manifest.json`;
      const key = `org-exports/${p.org.id}/${p.exportId}/manifest.json`;
      const bytes = new Uint8Array(await (await get(url, p.owner.token)).arrayBuffer());
      await env.ASSETS.put(
        key,
        bytes.map((b) => (b === 0x7b ? 0x5b : b)),
      );
      const bucket = env.ASSETS;
      const unconditional = bucket.get.bind(bucket);
      vi.spyOn(bucket, "get").mockImplementation(((k: string, options: R2GetOptions = {}) => {
        const { onlyIf: _ignored, ...rest } = options;
        return unconditional(k, rest);
      }) as typeof bucket.get);
      const answers = [
        await get(url, p.owner.token),
        await get(url, p.owner.token, { Range: "bytes=0-3" }),
      ];
      expect(
        await Promise.all(
          answers.map(async (res) => [res.status, ((await res.json()) as { code: string }).code]),
        ),
      ).toEqual([
        [409, "archive_changed"],
        [409, "archive_changed"],
      ]);
    });

    it("refuses a short replacement read by a range", async () => {
      expect(
        await changed(async (key) => {
          await env.ASSETS.put(key, "{}");
        }),
      ).toEqual([refusedGet, refusedHead, refusedGet, refusedGet, refusedGet, refusedGet]);
    });
  });

  it("refuses a path the archive does not name, though its key is under the export's prefix", async () => {
    const p = await published();
    const stray = `org-exports/${p.org.id}/${p.exportId}/stray.txt`;
    await env.ASSETS.put(stray, "stray");
    const issues = exportPaths.entities(p.rich.id, "issues");
    for (const path of ["stray.txt", `${issues}.bak`, "repos"]) {
      const res = await json<{ code: string }>(
        get(`${p.status.archive_url}${path}`, p.owner.token),
      );
      expect(res, path).toMatchObject({ status: 404, body: { code: "file_not_found" } });
    }
  });

  it("refuses an export not yet published", async () => {
    const s = await seed();
    const start = await started(s);
    const res = await json<{ code: string }>(
      get(`${start.url}/archive/manifest.json`, s.owner.token),
    );
    expect(res).toMatchObject({ status: 409, body: { code: "export_not_published" } });
  });

  it("is refused to a stranger, a member, an agent and a token without the permission", async () => {
    const p = await published();
    const url = `${p.status.archive_url}manifest.json`;
    const stranger = await principalWithToken("user");
    expect(await json(get(url, stranger.token))).toMatchObject({
      status: 404,
      body: { code: "org_not_found" },
    });
    const member = await principalWithToken("user");
    const handle = member.principalId.toLowerCase().replace("_", "-");
    await api("PUT", `/orgs/${p.org.login}/memberships/${handle}`, p.owner.token, {
      role: "member",
    });
    expect(await json(get(url, member.token))).toMatchObject({
      status: 403,
      body: { code: "forbidden" },
    });
    const agent = await principalWithToken("agent", "pat", { owner: p.owner.principalId });
    expect(await json(get(url, agent.token))).toMatchObject({
      status: 403,
      body: { code: "principal_type_not_allowed" },
    });
    const narrow = await scopedToken(p.owner.principalId, ["organization_administration:read"]);
    expect(await json(get(url, narrow))).toMatchObject({
      status: 403,
      body: { code: "missing_permission" },
    });
    const scoped = await scopedToken(p.owner.principalId, ["organization_exports:read"]);
    expect((await get(url, scoped)).status).toBe(200);
  });
});
