import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { actionsAccessHooks } from "../src/repos/actions-access.js";
import { advanceTransfer, transferHooks } from "../src/repos/transfer.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { scopedToken } from "./helpers/principals.js";

type Repo = { id: string; name: string; owner: string };

let admin: Who;

beforeAll(async () => {
  admin = await user(true);
});

afterEach(() => {
  delete actionsAccessHooks.afterAuthorize;
  delete transferHooks.afterGeneration;
});

async function newOrg(owner: Who): Promise<string> {
  const login = uniqueId("org").slice(0, 39);
  const res = await api("POST", "/admin/organizations", admin.token, {
    login,
    admin: owner.handle,
  });
  expect(res.status).toBe(201);
  return login;
}

async function newRepo(owner: Who, path = "/user/repos"): Promise<Repo> {
  const res = await json<Repo>(api("POST", path, owner.token, { name: uniqueId("a") }));
  expect(res.status).toBe(201);
  return res.body;
}

const path = (repo: Pick<Repo, "owner" | "name">) =>
  `/repos/${repo.owner}/${repo.name}/actions/permissions/access`;
const read = (who: { token: string }, repo: Pick<Repo, "owner" | "name">) =>
  json<{ access_level?: string; code?: string }>(api("GET", path(repo), who.token));
const set = (who: { token: string }, repo: Pick<Repo, "owner" | "name">, level: string) =>
  api("PUT", path(repo), who.token, { access_level: level });

const audited = (repoId: string) =>
  env.DIRECTORY.prepare(
    "SELECT details FROM audit_log WHERE action = 'repo.actions_access' AND target_id = ? ORDER BY seq",
  )
    .bind(repoId)
    .all<{ details: string }>()
    .then((r) => r.results.map((row) => JSON.parse(row.details)));

describe("actions access level", () => {
  it("is none for a new repository", async () => {
    const owner = await user();
    const repo = await newRepo(owner);
    expect(await read(owner, repo)).toEqual({ status: 200, body: { access_level: "none" } });
  });

  it("shares a user's repository with the user's repositories, audited once per change", async () => {
    const owner = await user();
    const repo = await newRepo(owner);
    expect((await set(owner, repo, "user")).status).toBe(204);
    expect((await set(owner, repo, "user")).status).toBe(204);
    expect((await read(owner, repo)).body).toEqual({ access_level: "user" });
    expect((await set(owner, repo, "none")).status).toBe(204);
    expect((await read(owner, repo)).body).toEqual({ access_level: "none" });
    expect(await audited(repo.id)).toEqual([
      { from: "none", to: "user" },
      { from: "user", to: "none" },
    ]);
  });

  it("refuses a level that does not fit the owner", async () => {
    const owner = await user();
    const mine = await newRepo(owner);
    const org = await newOrg(owner);
    const theirs = await newRepo(owner, `/orgs/${org}/repos`);
    const refused = await json<{ code: string }>(set(owner, mine, "organization"));
    expect(refused).toMatchObject({ status: 422, body: { code: "invalid_access_level" } });
    expect((await set(owner, theirs, "user")).status).toBe(422);
    expect((await set(owner, theirs, "organization")).status).toBe(204);
    expect((await read(owner, theirs)).body).toEqual({ access_level: "organization" });
    expect((await read(owner, mine)).body).toEqual({ access_level: "none" });
  });

  it("refuses enterprise and unknown levels", async () => {
    const owner = await user();
    const repo = await newRepo(owner);
    expect((await set(owner, repo, "enterprise")).status).toBe(422);
    expect((await read(owner, repo)).body).toEqual({ access_level: "none" });
  });

  it("hides the repository from a caller without administration", async () => {
    const owner = await user();
    const other = await user();
    const repo = await newRepo(owner);
    expect((await read(other, repo)).status).toBe(404);
    expect((await set(other, repo, "user")).status).toBe(404);
    expect((await read(owner, repo)).body).toEqual({ access_level: "none" });
  });

  it("lets an administration:read token read but not change it", async () => {
    const owner = await user();
    const repo = await newRepo(owner);
    const token = await scopedToken(owner.principalId, ["administration:read"]);
    expect((await read({ token }, repo)).body).toEqual({ access_level: "none" });
    expect((await set({ token }, repo, "user")).status).toBe(403);
    expect((await read(owner, repo)).body).toEqual({ access_level: "none" });
  });

  it("is reset to none, audited, when the repository is transferred", async () => {
    const owner = await user();
    const repo = await newRepo(owner);
    expect((await set(owner, repo, "user")).status).toBe(204);
    const org = await newOrg(owner);
    const moved = await api("POST", `/repos/${repo.owner}/${repo.name}/transfer`, owner.token, {
      new_owner: org,
    });
    expect(moved.status).toBe(200);
    expect((await read(owner, { owner: org, name: repo.name })).body).toEqual({
      access_level: "none",
    });
    expect(await audited(repo.id)).toEqual([
      { from: "none", to: "user" },
      { from: "user", to: "none", reason: "transfer" },
    ]);
    const times = await env.DIRECTORY.prepare(
      `SELECT action, at FROM audit_log WHERE target_id = ?
         AND action IN ('repo.transfer', 'repo.actions_access') ORDER BY seq DESC LIMIT 2`,
    )
      .bind(repo.id)
      .all<{ action: string; at: number }>();
    const [reset, transferred] = times.results;
    expect(reset?.action).toBe("repo.actions_access");
    expect(transferred?.action).toBe("repo.transfer");
    expect(reset?.at).toBe(transferred?.at);
  });

  it("writes no audit row for a transfer of a repository that shares nothing", async () => {
    const owner = await user();
    const repo = await newRepo(owner);
    const org = await newOrg(owner);
    const moved = await api("POST", `/repos/${repo.owner}/${repo.name}/transfer`, owner.token, {
      new_owner: org,
    });
    expect(moved.status).toBe(200);
    expect(await audited(repo.id)).toEqual([]);
  });

  it("refuses a former owner while a transfer has moved the directory but not landed", async () => {
    const owner = await user();
    const orgAdmin = await user();
    const org = await newOrg(orgAdmin);
    expect(
      (await api("PUT", `/orgs/${org}/memberships/${owner.handle}`, orgAdmin.token, {})).status,
    ).toBe(200);
    const repo = await newRepo(owner);
    transferHooks.afterGeneration = () => Promise.reject(new Error("held before landing"));
    const moving = await json<{ state: string }>(
      api("POST", `/repos/${repo.owner}/${repo.name}/transfer`, owner.token, { new_owner: org }),
    );
    expect(moving.body).toMatchObject({ state: "transferring" });
    delete transferHooks.afterGeneration;
    const moved = { owner: org, name: repo.name };
    expect((await read(owner, moved)).status).toBe(409);
    expect((await set(owner, moved, "organization")).status).toBe(409);
    expect(await advanceTransfer(env, repo.id)).toMatchObject({ state: "transferred" });
    expect((await read(orgAdmin, moved)).body).toEqual({ access_level: "none" });
    expect(await audited(repo.id)).toEqual([]);
  });

  describe("changes nothing when the repository changes after the request was authorized", () => {
    it("answers 409 while a transfer moves it", async () => {
      const owner = await user();
      const repo = await newRepo(owner);
      const org = await newOrg(owner);
      actionsAccessHooks.afterAuthorize = async () => {
        transferHooks.afterGeneration = () => Promise.reject(new Error("held before landing"));
        const moving = await json<{ state: string }>(
          api("POST", `/repos/${repo.owner}/${repo.name}/transfer`, owner.token, {
            new_owner: org,
          }),
        );
        expect(moving.body).toMatchObject({ state: "transferring" });
        delete transferHooks.afterGeneration;
      };
      const refused = await json<{ code: string }>(set(owner, repo, "user"));
      expect(refused).toMatchObject({ status: 409, body: { code: "repo_transferring" } });
      delete actionsAccessHooks.afterAuthorize;
      expect(await advanceTransfer(env, repo.id)).toMatchObject({ state: "transferred" });
      expect((await read(owner, { owner: org, name: repo.name })).body).toEqual({
        access_level: "none",
      });
      expect(await audited(repo.id)).toEqual([]);
    });

    it("answers 409 while a transfer is in its first step, before the owner changes", async () => {
      const owner = await user();
      const repo = await newRepo(owner);
      const org = await newOrg(owner);
      actionsAccessHooks.afterAuthorize = async () => {
        await env.DIRECTORY.prepare(
          `INSERT INTO repo_transfers (repo_id, transfer_id, from_owner, from_name, to_owner,
             to_name, step, created_at, updated_at)
           SELECT id, ?2, owner_id, name, ?3, name, 'freeze', 0, 0 FROM repos WHERE id = ?1`,
        )
          .bind(repo.id, uniqueId("xfer"), org)
          .run();
      };
      expect((await set(owner, repo, "user")).status).toBe(409);
      delete actionsAccessHooks.afterAuthorize;
      await env.DIRECTORY.prepare("DELETE FROM repo_transfers WHERE repo_id = ?")
        .bind(repo.id)
        .run();
      expect((await read(owner, repo)).body).toEqual({ access_level: "none" });
      expect(await audited(repo.id)).toEqual([]);
    });

    it("answers 404 once it belongs to another owner, so a user's level never lands on an organization's repository", async () => {
      const owner = await user();
      const repo = await newRepo(owner);
      const org = await newOrg(owner);
      actionsAccessHooks.afterAuthorize = async () => {
        const moved = await api("POST", `/repos/${repo.owner}/${repo.name}/transfer`, owner.token, {
          new_owner: org,
        });
        expect(moved.status).toBe(200);
      };
      expect((await set(owner, repo, "user")).status).toBe(404);
      delete actionsAccessHooks.afterAuthorize;
      expect((await read(owner, { owner: org, name: repo.name })).body).toEqual({
        access_level: "none",
      });
      expect(await audited(repo.id)).toEqual([]);
    });

    it("answers 404 after a transfer away and back, whose owner matches but whose grants may not", async () => {
      const owner = await user();
      const repo = await newRepo(owner);
      const org = await newOrg(owner);
      actionsAccessHooks.afterAuthorize = async () => {
        const away = await api("POST", `/repos/${repo.owner}/${repo.name}/transfer`, owner.token, {
          new_owner: org,
        });
        expect(away.status).toBe(200);
        const back = await api("POST", `/repos/${org}/${repo.name}/transfer`, owner.token, {
          new_owner: owner.handle,
        });
        expect(back.status).toBe(200);
      };
      expect((await set(owner, repo, "user")).status).toBe(404);
      delete actionsAccessHooks.afterAuthorize;
      expect((await read(owner, repo)).body).toEqual({ access_level: "none" });
      expect(await audited(repo.id)).toEqual([]);
    });

    it("reads nothing after a transfer away and back", async () => {
      const owner = await user();
      const repo = await newRepo(owner);
      const org = await newOrg(owner);
      actionsAccessHooks.afterAuthorize = async () => {
        delete actionsAccessHooks.afterAuthorize;
        const away = await api("POST", `/repos/${repo.owner}/${repo.name}/transfer`, owner.token, {
          new_owner: org,
        });
        expect(away.status).toBe(200);
        const back = await api("POST", `/repos/${org}/${repo.name}/transfer`, owner.token, {
          new_owner: owner.handle,
        });
        expect(back.status).toBe(200);
      };
      expect((await read(owner, repo)).status).toBe(404);
      expect((await read(owner, repo)).body).toEqual({ access_level: "none" });
    });

    it("answers 404 once its deletion started", async () => {
      const owner = await user();
      const repo = await newRepo(owner);
      actionsAccessHooks.afterAuthorize = async () => {
        expect(
          (await api("DELETE", `/repos/${repo.owner}/${repo.name}`, owner.token)).status,
        ).toBeLessThan(300);
      };
      expect((await set(owner, repo, "user")).status).toBe(404);
      const row = await env.DIRECTORY.prepare("SELECT actions_access FROM repos WHERE id = ?")
        .bind(repo.id)
        .first<{ actions_access: string }>();
      expect(row?.actions_access).toBe("none");
      expect(await audited(repo.id)).toEqual([]);
    });
  });
});
