// The whole-archive sentinel scan: distinct sentinel values in every column
// the export format excludes (credentials, grants, sessions, emails, private
// principal data, internal ids and work state), set through the API where
// one exists and in storage where none does; then an export to publication,
// and every byte of every object left under its prefix searched for each,
// every bundle's git objects inflated too. Values the format exports are
// planted beside them and must be found, so a scan that cannot see is caught.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import { parsePack, readBundle } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { api, json, type Who } from "./helpers/api.js";
import { putSecret } from "./helpers/ci-secrets.js";
import { call, drive, seed } from "./helpers/org-exports.js";
import { scopedToken } from "./helpers/principals.js";
import { postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { RECEIVER } from "./helpers/webhooks.js";

const fx = inject("pushFixtures");

afterEach(() => {
  vi.useRealTimers();
});

const encoder = new TextEncoder();

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let k = 0; k < needle.length; k++) if (haystack[at + k] !== needle[k]) continue outer;
    return true;
  }
  return false;
}

/** A bundle's git objects, inflated. */
async function packObjects(bundle: Uint8Array): Promise<Uint8Array[]> {
  const { pack } = readBundle(bundle);
  const objects: Uint8Array[] = [];
  const parsed = await parsePack(
    (async function* () {
      yield pack;
    })(),
    {
      zlib: createWorkersZlib(),
      memory: {
        reserve: async (bytes) => ({ bytes, release() {} }),
        tryReserve: (bytes) => ({ bytes, release() {} }),
      },
      readRange: async (offset, length) => pack.subarray(offset, offset + length),
      onObject: (object) => {
        objects.push(object.data);
      },
    },
  );
  parsed.release();
  return objects;
}

/** Every object under `prefix`, with a bundle's inflated git objects beside its bytes. */
async function archiveBytes(prefix: string): Promise<{ key: string; bytes: Uint8Array }[]> {
  const out: { key: string; bytes: Uint8Array }[] = [];
  let cursor: string | undefined;
  do {
    const listed = await env.ASSETS.list({ prefix, ...(cursor && { cursor }) });
    for (const { key } of listed.objects) {
      const object = await env.ASSETS.get(key);
      if (!object) throw new Error(`${key} vanished`);
      const bytes = new Uint8Array(await object.arrayBuffer());
      out.push({ key, bytes });
      if (key.endsWith(".bundle"))
        for (const data of await packObjects(bytes))
          out.push({ key: `${key} (object)`, bytes: data });
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return out;
}

function inRepo<T>(stub: DurableObjectStub<RepoDO>, fn: (sql: SqlStorage) => T) {
  return runInDurableObject(stub, (_, state) => fn(state.storage.sql));
}

describe("an organization export's whole archive", () => {
  it("holds no excluded value in any byte of any object, its bundles' git objects included", async () => {
    const s = await seed();
    const excluded = new Map<string, string>();
    const sentinel = (name: string) => {
      const value = `sentinel-${name}-${crypto.randomUUID()}`;
      excluded.set(name, value);
      return value;
    };
    const owner: Who = s.owner;
    const rich = s.rich;

    // Credentials and settings, through the API.
    const hook = await api("POST", `${rich.path}/hooks`, owner.token, {
      config: { url: RECEIVER, content_type: "json", secret: sentinel("webhook_secret") },
      events: ["push"],
    });
    expect(hook.status, await hook.clone().text()).toBe(201);
    for (const path of [rich.path, `/orgs/${s.org.login}`]) {
      const scope = path === rich.path ? "repo" : "org";
      const secret = await putSecret(
        owner,
        path,
        `SECRET_${scope.toUpperCase()}`,
        sentinel(`ci_secret_${scope}`),
        scope === "org" ? { visibility: "all" } : {},
      );
      expect(secret.status, await secret.clone().text()).toBeLessThan(300);
      const variable = await api("POST", `${path}/actions/variables`, owner.token, {
        name: `VARIABLE_${scope.toUpperCase()}`,
        value: sentinel(`ci_variable_${scope}`),
        ...(scope === "org" && { visibility: "all" }),
      });
      expect(variable.status, await variable.clone().text()).toBe(201);
    }

    // A dangling reply: a review comment's reply whose parent was deleted.
    const files = await json<{ files: { filename: string; status: string }[] }>(
      api("GET", `${rich.path}/pulls/${s.forked}/files`, owner.token),
    );
    const file = files.body.files.find((f) => f.status === "added") ?? files.body.files[0];
    if (!file) throw new Error("the pull request changes no file");
    const head = await json<{ head: { sha: string } }>(
      api("GET", `${rich.path}/pulls/${s.forked}`, owner.token),
    );
    const parent = await call<{ id: number }>(
      owner,
      "POST",
      `${rich.path}/pulls/${s.forked}/comments`,
      { body: "Parent", commit_id: head.body.head.sha, path: file.filename, line: 1 },
    );
    await call(owner, "POST", `${rich.path}/pulls/${s.forked}/comments`, {
      body: "Reply",
      in_reply_to: parent.id,
    });
    const deleted = await api("DELETE", `${rich.path}/pulls/comments/${parent.id}`, owner.token);
    expect(deleted.status).toBe(200);

    // A deleted tag a published release still names.
    const tagDeleted = await postPush(
      {
        repo: { id: rich.id, name: rich.name, stub: rich.stub },
        owner: {
          principalId: owner.principalId,
          token: await scopedToken(owner.principalId, [], "git"),
        },
        path: `/${s.org.login}/${rich.name}.git`,
      },
      pushBody([{ old: fx.tag, new: ZERO, ref: "refs/tags/v1" }]),
    );
    expect(tagDeleted.status).toBe(200);

    // Exported values, which the scan must find.
    const exported = new Map<string, string>();
    const plant = (name: string) => {
      const value = `exported-${name}-${crypto.randomUUID()}`;
      exported.set(name, value);
      return value;
    };
    await call(owner, "POST", `${rich.path}/issues`, {
      title: "Planted",
      body: plant("issue_body"),
    });
    await call(owner, "POST", `${s.plain.path}/file-commits`, {
      branch: "main",
      message: "planted",
      changes: [{ path: "planted.txt", content: plant("committed_file") }],
    });

    // Columns no operation writes: set in storage, for each repository.
    for (const repo of [rich, s.plain]) {
      const tag = repo === rich ? "rich" : "plain";
      await inRepo(repo.stub, (sql) => {
        sql.exec("UPDATE repo_meta SET epoch_uuid = ?", sentinel(`epoch_uuid_${tag}`));
        sql.exec("UPDATE issues SET conversation_id = ?", sentinel(`issue_conversation_${tag}`));
        sql.exec(
          "UPDATE pull_requests SET conversation_id = ?, last_pusher_grant = ?",
          sentinel(`pull_conversation_${tag}`),
          sentinel(`last_pusher_grant_${tag}`),
        );
        sql.exec(
          "UPDATE audit_log SET token_id = ?, grant_id = ?, request_id = ?",
          sentinel(`audit_token_${tag}`),
          sentinel(`audit_grant_${tag}`),
          sentinel(`audit_request_${tag}`),
        );
      });
    }
    // The historical head: one the pull request had before its current one.
    await inRepo(rich.stub, (sql) => {
      sql.exec("INSERT INTO pull_heads (pr_number, sha) VALUES (?, ?)", s.forked, fx.c1);
      sql.exec(
        `UPDATE release_asset_uploads SET token_id = ?, grant_id = ?, completion_token = ?,
           multipart_id = ?`,
        sentinel("upload_token_id"),
        sentinel("upload_grant_id"),
        sentinel("upload_completion_token"),
        sentinel("upload_multipart_id"),
      );
      const counted = (table: string) =>
        sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
      expect(counted("release_asset_uploads")).toBeGreaterThan(0);
      expect(counted("audit_log")).toBeGreaterThan(0);
      // Values that cannot be replaced without breaking what they name: searched as they are.
      for (const { object_id } of sql
        .exec<{ object_id: string }>("SELECT object_id FROM release_assets")
        .toArray())
        excluded.set(`asset_object_id_${object_id}`, object_id);
      for (const { secrets } of sql.exec<{ secrets: string }>("SELECT secrets FROM webhooks"))
        excluded.set("webhook_sealed_secrets", secrets);
    });

    // Private principal data and sessions, in the directory.
    for (const who of [owner, s.contributor]) {
      const tag = who === owner ? "owner" : "contributor";
      await env.DIRECTORY.batch([
        env.DIRECTORY.prepare("UPDATE principals SET display_name = ? WHERE id = ?").bind(
          sentinel(`display_name_${tag}`),
          who.principalId,
        ),
        env.DIRECTORY.prepare(
          `INSERT INTO user_emails (id, principal_id, address, address_key, verified_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(
          uniqueId("eml"),
          who.principalId,
          `${sentinel(`email_${tag}`)}@example.test`,
          excluded.get(`email_${tag}`),
          Date.now(),
          Date.now(),
        ),
        env.DIRECTORY.prepare(
          `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(
          sentinel(`session_id_${tag}`),
          crypto.randomUUID().replaceAll("-", "").repeat(2),
          who.principalId,
          Date.now(),
          Date.now() + 3_600_000,
        ),
      ]);
      excluded.set(`token_${tag}`, who.token);
      const tokens = await env.DIRECTORY.prepare("SELECT id FROM tokens WHERE principal_id = ?")
        .bind(who.principalId)
        .all<{ id: string }>();
      for (const { id } of tokens.results) excluded.set(`token_id_${id}`, id);
    }

    const started = await json<{ id: string }>(
      api("POST", `/orgs/${s.org.login}/exports`, owner.token, {}),
    );
    expect(started.status).toBe(202);
    const status = await drive(s.stub, started.body.id);
    expect(status, status.error ?? "").toMatchObject({ state: "published", phase: "finished" });
    expect(status.repos.map((r) => r.outcome)).toEqual(["kept", "kept"]);

    const objects = await archiveBytes(status.prefix as string);
    expect(objects.some((o) => o.key.endsWith("repo.bundle"))).toBe(true);
    expect(objects.some((o) => o.key.includes("/assets/"))).toBe(true);
    const found = (value: string) =>
      objects.filter((o) => contains(o.bytes, encoder.encode(value))).map((o) => o.key);
    for (const [name, value] of exported) expect(found(value), name).not.toEqual([]);
    const leaks = [...excluded].flatMap(([name, value]) =>
      found(value).map((key) => `${name} in ${key}`),
    );
    expect(leaks).toEqual([]);
    expect(excluded.size).toBeGreaterThanOrEqual(30);
  });
});
