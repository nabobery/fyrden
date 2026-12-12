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
import { principalWithToken, scopedToken } from "./helpers/principals.js";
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
    const excluded = new Map<string, string | Uint8Array>();
    const sentinel = (name: string) => {
      const value = `sentinel-${name}-${crypto.randomUUID()}`;
      excluded.set(name, value);
      return value;
    };
    // Integers no timestamp, count or id here reaches, searched as their decimal digits.
    let numbers = 0;
    const number = (name: string) => {
      const value = 4_071_000_000_000 + ++numbers * 1_000_003;
      excluded.set(name, String(value));
      return value;
    };
    const changed = (sql: SqlStorage, query: string, ...bindings: unknown[]) =>
      expect(sql.exec(query, ...bindings).rowsWritten, query).toBeGreaterThan(0);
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

    // A deleted issue's tombstone, and an issue comment.
    const doomed = await call<{ number: number }>(owner, "POST", `${rich.path}/issues`, {
      title: "Doomed",
    });
    expect(
      (await api("DELETE", `${rich.path}/issues/${doomed.number}`, owner.token)).status,
    ).toBeLessThan(300);
    await call(owner, "POST", `${rich.path}/issues/1/comments`, { body: "A comment" });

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

    // Columns no operation writes: set in storage.
    for (const repo of [rich, s.plain]) {
      const tag = repo === rich ? "rich" : "plain";
      await inRepo(repo.stub, (sql) => {
        changed(
          sql,
          // Not name_gen: the directory's copy must agree for the repository to be exported.
          "UPDATE repo_meta SET epoch_uuid = ?, next_reaction_id = ?",
          sentinel(`epoch_uuid_${tag}`),
          number(`next_reaction_id_${tag}`),
        );
        changed(
          sql,
          "UPDATE audit_log SET token_id = ?, grant_id = ?, request_id = ?",
          sentinel(`audit_token_${tag}`),
          sentinel(`audit_grant_${tag}`),
          sentinel(`audit_request_${tag}`),
        );
      });
    }
    await inRepo(rich.stub, (sql) => {
      changed(
        sql,
        "UPDATE issues SET conversation_id = ?, version = ?",
        sentinel("issue_conversation"),
        number("issue_version"),
      );
      changed(
        sql,
        `UPDATE pull_requests SET conversation_id = ?, last_pusher_grant = ?, version = ?,
           generation = ?, head_ref_version = ?, reviews_revision = ?`,
        sentinel("pull_conversation"),
        sentinel("last_pusher_grant"),
        number("pull_version"),
        number("pull_generation"),
        number("pull_head_ref_version"),
        number("pull_reviews_revision"),
      );
      changed(
        sql,
        "UPDATE issue_tombstones SET version = ?, deleted_epoch = ?, deleted_seq = ?",
        number("tombstone_version"),
        number("tombstone_deleted_epoch"),
        number("tombstone_deleted_seq"),
      );
      changed(sql, "UPDATE comments SET version = ?", number("comment_version"));
      changed(
        sql,
        `UPDATE release_asset_uploads SET token_id = ?, grant_id = ?, completion_token = ?,
           multipart_id = ?`,
        sentinel("upload_token_id"),
        sentinel("upload_grant_id"),
        sentinel("upload_completion_token"),
        sentinel("upload_multipart_id"),
      );
      // The historical head: one the pull request had before its current one.
      changed(sql, "INSERT INTO pull_heads (pr_number, sha) VALUES (?, ?)", s.forked, fx.c1);
      // Values that cannot be replaced without breaking what they name: searched as they are,
      // a sealed value by each of its encoded runs (its JSON's quotes would be escaped in a line).
      for (const { object_id } of sql
        .exec<{ object_id: string }>("SELECT object_id FROM release_assets")
        .toArray())
        excluded.set(`asset_object_id_${object_id}`, object_id);
      for (const { secrets } of sql.exec<{ secrets: string }>("SELECT secrets FROM webhooks"))
        for (const run of secrets.match(/[A-Za-z0-9+/=_-]{24,}/g) ?? [])
          excluded.set(`webhook_sealed_${run}`, run);
    });

    // The deployment's keys, as configured and as bytes.
    for (const name of ["SIGNING_KEY", "WEBHOOKS_KEY", "CI_SECRETS_KEY", "EMAIL_KEY"] as const) {
      const value = (env as unknown as Record<string, string>)[name] as string;
      excluded.set(name, value);
      const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
      excluded.set(
        `${name}_bytes`,
        Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (c) =>
          c.charCodeAt(0),
        ),
      );
    }

    // Private principal data, sessions, signing keys and grants, in the directory.
    const sessionHash = (name: string) => {
      const value = [...crypto.getRandomValues(new Uint8Array(32))]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      excluded.set(name, value);
      return value;
    };
    const agent = await principalWithToken("agent", "pat", { owner: owner.principalId });
    const grantId = sentinel("grant_id");
    await env.DIRECTORY.prepare(
      `INSERT INTO grants (id, grantor_id, agent_id, root_id, depth, scopes, expires_at, created_by,
         created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    )
      .bind(
        grantId,
        owner.principalId,
        agent.principalId,
        grantId,
        JSON.stringify(["contents:read"]),
        Date.now() + 3_600_000,
        owner.principalId,
        Date.now(),
      )
      .run();
    excluded.set("agent_token", agent.token);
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
          sessionHash(`session_token_hash_${tag}`),
          who.principalId,
          Date.now(),
          Date.now() + 3_600_000,
        ),
      ]);
      await env.DIRECTORY.prepare(
        `INSERT INTO ssh_signing_keys (id, principal_id, title, key, fingerprint, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          sentinel(`ssh_key_id_${tag}`),
          who.principalId,
          sentinel(`ssh_key_title_${tag}`),
          sentinel(`ssh_key_${tag}`),
          sentinel(`ssh_key_fingerprint_${tag}`),
          Date.now(),
        )
        .run();
      excluded.set(`token_${tag}`, who.token);
    }
    for (const who of [owner, s.contributor, agent]) {
      const tokens = await env.DIRECTORY.prepare(
        "SELECT id, token_hash FROM tokens WHERE principal_id = ?",
      )
        .bind(who.principalId)
        .all<{ id: string; token_hash: string }>();
      expect(tokens.results.length, who.principalId).toBeGreaterThan(0);
      for (const { id, token_hash } of tokens.results) {
        excluded.set(`token_id_${id}`, id);
        excluded.set(`token_hash_${id}`, token_hash);
      }
    }

    // The CI secrets as stored: each sealed value, its nonce and its data key wrapped.
    const stored = await runInDurableObject(s.stub, (_, state) => ({
      secrets: state.storage.sql
        .exec<{ scope: string; name: string; nonce: string; ciphertext: string }>(
          "SELECT scope, name, nonce, ciphertext FROM ci_secrets ORDER BY name",
        )
        .toArray(),
      keys: state.storage.sql
        .exec<{ generation: number; wrapped: string; nonce: string }>(
          "SELECT generation, wrapped, nonce FROM ci_data_keys",
        )
        .toArray(),
    }));
    expect(stored.secrets.map((row) => [row.scope, row.name])).toEqual([
      ["org", "SECRET_ORG"],
      [rich.id, "SECRET_REPO"],
    ]);
    expect(stored.keys.length).toBeGreaterThan(0);
    for (const row of stored.secrets) {
      excluded.set(`ci_secret_nonce_${row.name}`, row.nonce);
      excluded.set(`ci_secret_ciphertext_${row.name}`, row.ciphertext);
    }
    for (const row of stored.keys) {
      excluded.set(`ci_data_key_wrapped_${row.generation}`, row.wrapped);
      excluded.set(`ci_data_key_nonce_${row.generation}`, row.nonce);
    }

    const started = await json<{ id: string }>(
      api("POST", `/orgs/${s.org.login}/exports`, owner.token, {}),
    );
    expect(started.status).toBe(202);
    const status = await drive(s.stub, started.body.id);
    expect(status, JSON.stringify(status.repos)).toMatchObject({
      state: "published",
      phase: "finished",
    });
    expect(status.repos.map((r) => r.outcome)).toEqual(["kept", "kept"]);

    const objects = await archiveBytes(status.prefix as string);
    expect(objects.some((o) => o.key.endsWith("repo.bundle"))).toBe(true);
    expect(objects.some((o) => o.key.includes("/assets/"))).toBe(true);
    const found = (value: string | Uint8Array) => {
      const needle = typeof value === "string" ? encoder.encode(value) : value;
      return objects.filter((o) => contains(o.bytes, needle)).map((o) => o.key);
    };
    for (const [name, value] of exported) expect(found(value), name).not.toEqual([]);
    const leaks = [...excluded].flatMap(([name, value]) =>
      found(value).map((key) => `${name} in ${key}`),
    );
    expect(leaks).toEqual([]);
    expect(excluded.size).toBeGreaterThanOrEqual(60);

    // The cases the format calls out reached the archive.
    const lines = (file: string) =>
      new TextDecoder()
        .decode(objects.find((o) => o.key.endsWith(`/repos/${rich.id}/${file}`))?.bytes)
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const replies = lines("review-comments.jsonl") as { id: number; inReplyTo: number | null }[];
    expect(
      replies.some((c) => c.inReplyTo !== null && !replies.some((p) => p.id === c.inReplyTo)),
    ).toBe(true);
    expect(lines("pull-heads.jsonl")).toContainEqual({ number: s.forked, sha: fx.c1 });
    expect(lines("pulls.jsonl")).toContainEqual(
      expect.objectContaining({ head: { kind: "fork", sourceRepoId: expect.any(String) } }),
    );
    expect(lines("issue-tombstones.jsonl")).toContainEqual(
      expect.objectContaining({ number: doomed.number }),
    );
    expect(lines("releases.jsonl")).toContainEqual(expect.objectContaining({ tagName: "v1" }));
    const bundle = objects.find((o) => o.key.endsWith(`/repos/${rich.id}/repo.bundle`));
    expect(readBundle(bundle?.bytes as Uint8Array).references.map((r) => r.name)).not.toContain(
      "refs/tags/v1",
    );
  });
});
