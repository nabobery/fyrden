// A repository's recent audit log: what the repository object recorded,
// newest first, to its administrators only, with an allowlist of details and
// an honest bound where the archiver pruned older rows.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { auditArchiveHandler } from "../src/do/base/audit-archiver.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import { AUDIT_SCAN_ROWS, readAuditLog } from "../src/do/repo/audit-log.js";
import { auditDetails } from "../src/repos/audit.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { callTool } from "./helpers/mcp.js";

type Actor = { id: string; login: string | null; type: string };
type Entry = {
  id: number;
  at: number;
  action: string;
  actor: Actor | null;
  performed_via_agents: string[];
  performed_via_agent_actors: Actor[];
  details: Record<string, unknown>;
};
type Page = { entries: Entry[]; archived_before: number | null; next_cursor: string | null };

let owner: Who;
let repo: { id: string; name: string };
let path: string;

const audit = (token: string, query = "") =>
  json<Page & { code?: string }>(api("GET", `${path}/audit${query}`, token));

beforeEach(async () => {
  owner = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
});

describe("a repository's audit log", () => {
  it("lists what was done, newest first, with who did it through which agents", async () => {
    const agent = await agentFor(owner, ["issues:write"]);
    const opened = await json<{ number: number }>(
      api("POST", `${path}/issues`, agent.delegated, { title: "Bug" }),
    );
    expect(opened.status).toBe(201);
    expect(
      (await api("POST", `${path}/labels`, owner.token, { name: "triage", color: "ff0000" }))
        .status,
    ).toBe(201);

    const got = await audit(owner.token);
    expect(got.status).toBe(200);
    expect(got.body.archived_before).toBeNull();
    expect(got.body.next_cursor).toBeNull();
    const me = { id: owner.principalId, login: owner.handle, type: "user" };
    expect(got.body.entries.map((e) => e.action)).toEqual(["label.create", "issue.open"]);
    const [label, issue] = got.body.entries;
    expect(label).toEqual({
      id: expect.any(Number),
      at: expect.any(Number),
      action: "label.create",
      actor: me,
      performed_via_agents: [],
      performed_via_agent_actors: [],
      details: { label: "triage" },
    });
    expect(issue).toEqual({
      id: expect.any(Number),
      at: expect.any(Number),
      action: "issue.open",
      actor: me,
      performed_via_agents: [agent.id],
      performed_via_agent_actors: [{ id: agent.id, login: agent.handle, type: "agent" }],
      details: { number: opened.body.number },
    });
    expect((label?.id ?? 0) > (issue?.id ?? 0)).toBe(true);
  });

  it("goes page by page, and filters by action and by actor", async () => {
    const other = await user();
    expect(
      (
        await api("PUT", `${path}/collaborators/${other.handle}`, owner.token, {
          permission: "pull",
        })
      ).status,
    ).toBe(200);
    for (const who of [owner, other, owner])
      expect((await api("POST", `${path}/issues`, who.token, { title: "Bug" })).status).toBe(201);

    const first = await audit(owner.token, "?per_page=2");
    expect(first.body.entries.map((e) => e.details.number)).toEqual([3, 2]);
    expect(first.body.next_cursor).not.toBeNull();
    const second = await audit(
      owner.token,
      `?per_page=2&cursor=${encodeURIComponent(first.body.next_cursor ?? "")}`,
    );
    expect(second.body.entries.map((e) => e.details.number)).toEqual([1]);
    expect(second.body.next_cursor).toBeNull();

    const byOther = await audit(owner.token, `?actor_id=${other.principalId}`);
    expect(byOther.body.entries.map((e) => [e.action, e.details.number])).toEqual([
      ["issue.open", 2],
    ]);
    const opens = await audit(owner.token, "?action=issue.open&per_page=100");
    expect(opens.body.entries).toHaveLength(3);
    expect((await audit(owner.token, "?action=label.create")).body.entries).toEqual([]);
  });

  it("is answered to administrators only", async () => {
    const writer = await user();
    expect(
      (
        await api("PUT", `${path}/collaborators/${writer.handle}`, owner.token, {
          permission: "maintain",
        })
      ).status,
    ).toBe(200);
    expect(await audit(writer.token)).toMatchObject({
      status: 404,
      body: { code: "repo_not_found" },
    });
    const stranger = await user();
    expect(await audit(stranger.token)).toMatchObject({
      status: 404,
      body: { code: "repo_not_found" },
    });
    const narrow = await agentFor(owner, ["issues:read"]);
    expect((await audit(narrow.delegated)).status).toBe(403);
    const admin = await agentFor(owner, ["administration:read"]);
    expect((await audit(admin.delegated)).status).toBe(200);
  });

  it("shows only the allowlisted details of a row, never its token, grant or request", async () => {
    await runInDurableObject(env.REPO.getByName(repo.id), async (_: RepoDO, state) => {
      state.storage.sql.exec(
        `INSERT INTO audit_log (epoch_gen, at, actor_id, on_behalf_of, act_chain, token_id,
           grant_id, action, target_id, result, details, request_id)
         VALUES (1, 5, ?, ?, NULL, 'tok_secret', 'grt_secret', 'release_asset.upload', ?, 'ok', ?,
           'req_secret')`,
        owner.principalId,
        owner.principalId,
        repo.id,
        JSON.stringify({
          release: 4,
          tag: "v1",
          principal: "usr_hidden",
          grantId: "grt_hidden",
          refusal: { code: "x" },
          number: "7",
        }),
      );
    });
    const got = await audit(owner.token, "?action=release_asset.upload");
    expect(got.body.entries).toHaveLength(1);
    expect(got.body.entries[0]?.details).toEqual({ release: 4, tag: "v1" });
    expect(JSON.stringify(got.body)).not.toMatch(/secret|hidden|refusal|grt_|tok_|req_/);
  });

  it("examines a bounded number of rows a page, a filter going on by cursor", async () => {
    await runInDurableObject(env.REPO.getByName(repo.id), async (_: RepoDO, state) => {
      for (let i = 0; i < AUDIT_SCAN_ROWS + 5; i++)
        state.storage.sql.exec(
          `INSERT INTO audit_log (epoch_gen, at, actor_id, action, target_id, result, details)
           VALUES (0, ?, ?, ?, ?, 'ok', NULL)`,
          i,
          owner.principalId,
          i === 0 ? "label.delete" : "refs.update",
          repo.id,
        );
    });
    const first = await audit(owner.token, "?action=label.delete");
    expect(first.status).toBe(200);
    expect(first.body.entries).toEqual([]);
    expect(first.body.next_cursor).not.toBeNull();
    const second = await audit(
      owner.token,
      `?action=label.delete&cursor=${encodeURIComponent(first.body.next_cursor ?? "")}`,
    );
    expect(second.body.entries.map((e) => e.action)).toEqual(["label.delete"]);
    expect(second.body.next_cursor).toBeNull();
  });

  it("refuses a cursor made before a restore, and one it never made", async () => {
    for (let i = 0; i < 2; i++)
      expect((await api("POST", `${path}/issues`, owner.token, { title: "Bug" })).status).toBe(201);
    const first = await audit(owner.token, "?per_page=1");
    const cursor = encodeURIComponent(first.body.next_cursor ?? "");
    await runInDurableObject(env.REPO.getByName(repo.id), async (_: RepoDO, state) => {
      state.storage.sql.exec("UPDATE repo_meta SET epoch_gen = epoch_gen + 1");
    });
    expect(await audit(owner.token, `?cursor=${cursor}`)).toMatchObject({
      status: 409,
      body: { code: "cursor_stale" },
    });
    const unsafe = btoa("0.9999999999999999").replace(/=+$/, "");
    expect(await audit(owner.token, `?cursor=${unsafe}`)).toMatchObject({
      status: 422,
      body: { code: "invalid_cursor" },
    });
  });

  it("is a tool", async () => {
    const result = await callTool(owner.token, "list_repository_audit_log", {
      owner: owner.handle,
      repo: repo.name,
    });
    expect(result.isError).toBeFalsy();
  });
});

describe("audit details", () => {
  it("keep listed keys of their own type and drop everything else", () => {
    expect(
      auditDetails({
        number: 3,
        comment: 1.5,
        sha: "abc",
        base: { from: "a", to: "b" },
        via: "push",
        refs: 2,
        token: "t",
      }),
    ).toEqual({ number: 3, sha: "abc", via: "push", refs: 2 });
    expect(auditDetails(null)).toEqual({});
    expect(auditDetails([1])).toEqual({});
    expect(auditDetails({ label: "x".repeat(257) })).toEqual({});
  });
});

describe("archived_before", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const T0 = Date.UTC(2026, 9, 13, 10);

  function withRows<R>(
    ats: number[],
    fn: (a: {
      storage: DurableObjectStorage;
      archive: (now: number) => Promise<void>;
    }) => R | Promise<R>,
  ) {
    return runInDurableObject(env.REPO.getByName(uniqueId("rep_")), async (_: RepoDO, state) => {
      for (const at of ats)
        state.storage.sql.exec(
          `INSERT INTO audit_log (epoch_gen, at, actor_id, action, target_id, result, details)
           VALUES (1, ?, 'usr_actor', 'refs.update', 'rep_x', 'ok', '{"refs":1}')`,
          at,
        );
      let now = T0;
      const handler = auditArchiveHandler({
        storage: state.storage,
        bucket: { put: async () => null as unknown as R2Object },
        now: () => now,
        org: () => "usr_org",
        source: () => "rep_x",
      });
      const archive = async (at: number) => {
        now = at;
        for (let i = 0; i < 10; i++) {
          const slice = await handler.runSlice({
            jobId: "j",
            kind: "audit_archive",
            cursor: null,
            attempts: 0,
            lastAttempt: false,
            claim: 1,
          });
          if (slice.done || slice.runAfterMs !== 0) break;
        }
      };
      return fn({ storage: state.storage, archive });
    });
  }

  const query = { before: null, limit: 10, action: null, actorId: null };
  const read = (storage: DurableObjectStorage, now: number) => {
    const page = readAuditLog(storage, 1, query, now);
    if ("stale" in page) throw new Error("stale");
    return page;
  };

  it("is null while nothing was pruned, archived or not", async () => {
    await withRows([T0, T0 + 1], async ({ storage, archive }) => {
      expect(read(storage, T0).archivedBefore).toBeNull();
      await archive(T0);
      const page = read(storage, T0);
      expect(page.entries).toHaveLength(2);
      expect(page.archivedBefore).toBeNull();
    });
  });

  it("is when the oldest row left was written, once older ones were pruned", async () => {
    await withRows([T0, T0 + 1], async ({ storage, archive }) => {
      await archive(T0);
      storage.sql.exec(
        `INSERT INTO audit_log (epoch_gen, at, actor_id, action, target_id, result, details)
         VALUES (1, ?, 'usr_actor', 'refs.update', 'rep_x', 'ok', NULL)`,
        T0 + 8 * DAY,
      );
      await archive(T0 + 8 * DAY);
      const page = read(storage, T0 + 8 * DAY);
      expect(page.entries.map((e) => e.at)).toEqual([T0 + 8 * DAY]);
      expect(page.archivedBefore).toBe(T0 + 8 * DAY);
    });
  });

  it("is an exclusive bound: a row pruned at the same time as one held may be missing", async () => {
    await withRows([T0], async ({ storage, archive }) => {
      await archive(T0);
      storage.sql.exec(
        `INSERT INTO audit_log (epoch_gen, at, actor_id, action, target_id, result, details)
         VALUES (1, ?, 'usr_actor', 'refs.update', 'rep_x', 'ok', NULL)`,
        T0,
      );
      await archive(T0 + 8 * DAY);
      const page = read(storage, T0 + 8 * DAY);
      expect(page.entries.map((e) => [e.seq, e.at])).toEqual([[2, T0]]);
      expect(page.archivedBefore).toBe(T0);
    });
  });

  it("is the time asked when every row was pruned", async () => {
    await withRows([T0, T0 + 1], async ({ storage, archive }) => {
      await archive(T0);
      await archive(T0 + 8 * DAY);
      const page = read(storage, T0 + 9 * DAY);
      expect(page.entries).toEqual([]);
      expect(page.archivedBefore).toBe(T0 + 9 * DAY);
    });
  });
});
