// Who may use the two release asset routes outside the registry, a part's
// PUT and a download: the same checks a registry operation gets, the
// repository's own authorization after them, and a draft's asset kept from
// readers.
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { agentFor, delegate, exchange } from "./helpers/agents.js";
import { api, user } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";
import { scopedToken } from "./helpers/principals.js";
import {
  abort,
  begin,
  bytesOf,
  complete,
  draft,
  putPart,
  upload,
} from "./helpers/release-assets.js";
import { type ReleaseRepo, releaseRepo } from "./helpers/releases.js";
import { priorWorkerCaller } from "./helpers/session-calls.js";

const fx = inject("gcFixtures");

let r: ReleaseRepo;
let release: number;

beforeEach(async () => {
  r = await releaseRepo(fx.repo);
  release = await draft(r, "v-auth");
});

const download = (token: string) =>
  exports.default.fetch(
    `${ORIGIN}/api/repos/${r.owner.handle}/${r.name}/releases/download/v-auth/a.bin`,
    { headers: { Authorization: `Bearer ${token}` } },
  );

describe("a part's PUT", () => {
  it("needs contents:write, the repository, and the session's own principal", async () => {
    const begun = await begin(r, release, { name: "a", size: 4 });
    const url = begun.body.parts_url;
    const reader = await scopedToken(r.owner.principalId, ["contents:read"]);
    const read = await putPart(url, 1, bytesOf(4), reader);
    expect([read.status, read.body.code]).toEqual([403, "missing_permission"]);
    const stranger = await user();
    expect((await putPart(url, 1, bytesOf(4), stranger.token)).status).toBe(404);
    const writer = await scopedToken(r.owner.principalId, ["contents:write"]);
    // Another token of the same principal may send parts; only completing is the beginner's.
    expect((await putPart(url, 1, bytesOf(4), writer)).status).toBe(200);
  });

  it("is refused to a collaborator who isn't the session's principal", async () => {
    const begun = await begin(r, release, { name: "a", size: 4 });
    const other = await user();
    await api("PUT", `${r.path}/collaborators/${other.handle}`, r.owner.token, {
      permission: "push",
    });
    const put = await putPart(begun.body.parts_url, 1, bytesOf(4), other.token);
    expect([put.status, put.body.code]).toEqual([404, "upload_not_found"]);
  });
});

describe("a session's grant", () => {
  async function reach(uploadId: string, partsUrl: string, token: string, grantId: string | null) {
    const put = await putPart(partsUrl, 1, bytesOf(4), token);
    const view = await r.stub.releaseAssetUpload(uploadId, {
      principal: r.owner.principalId,
      grantId,
    });
    const ended = await abort(r, uploadId, token);
    return {
      part: [put.status, put.body.code ?? null],
      view: view.ok ? "ok" : view.code,
      abort: [ended.status, ended.body.code ?? null],
    };
  }
  const allowed = { part: [200, null], view: "ok", abort: [200, null] };

  describe("checked by the object, for a caller named with its grant", () => {
    async function reachObject(uploadId: string, grantId: string | null) {
      const holder = { principal: r.owner.principalId, grantId };
      const outcome = (answer: { ok: boolean; status?: number; code?: string }) =>
        answer.ok ? "ok" : [answer.status, answer.code];
      return {
        part: outcome(await r.stub.releaseAssetPartTarget(uploadId, holder, 1, 4)),
        view: outcome(await r.stub.releaseAssetUpload(uploadId, holder)),
        abort: outcome(await r.stub.abortReleaseAsset(uploadId, holder)),
      };
    }
    const notFound = [404, "upload_not_found"];
    const refusedByObject = { part: notFound, view: notFound, abort: notFound };
    const allowedByObject = { part: "ok", view: "ok", abort: "ok" };

    it("keeps an agent acting for the user out of the user's own session", async () => {
      const agent = await agentFor(r.owner, ["contents:write"]);
      const begun = await begin(r, release, { name: "u", size: 4 });
      expect(await reachObject(begun.body.id, agent.grantId)).toEqual(refusedByObject);
      expect(await reachObject(begun.body.id, null)).toEqual(allowedByObject);
    });

    it("keeps the user out of a session their agent began for them", async () => {
      const agent = await agentFor(r.owner, ["contents:write"]);
      const begun = await begin(r, release, { name: "g", size: 4 }, agent.delegated);
      expect(begun.status).toBe(201);
      expect(await reachObject(begun.body.id, null)).toEqual(refusedByObject);
      expect(await reachObject(begun.body.id, agent.grantId)).toEqual(allowedByObject);
    });

    it("keeps two grants of the same agent apart", async () => {
      const agent = await agentFor(r.owner, ["contents:write"]);
      const second = await delegate(r.owner, agent.handle, agent.own, {
        scopes: ["contents:write"],
      });
      const begun = await begin(r, release, { name: "g", size: 4 }, agent.delegated);
      expect(await reachObject(begun.body.id, second.grantId)).toEqual(refusedByObject);
      expect(await reachObject(begun.body.id, agent.grantId)).toEqual(allowedByObject);
    });
  });

  it("serves another plain token of the user as before", async () => {
    const begun = await begin(r, release, { name: "a", size: 4 });
    const writer = await scopedToken(r.owner.principalId, ["contents:write"]);
    expect(await reach(begun.body.id, begun.body.parts_url, writer, null)).toEqual(allowed);
  });

  it("serves another token under the same grant, and completes only with the token that began it", async () => {
    const agent = await agentFor(r.owner, ["contents:write"]);
    const sibling = await exchange(agent.own, agent.grantId);
    const begun = await begin(r, release, { name: "g", size: 4 }, agent.delegated);
    const put = await putPart(begun.body.parts_url, 1, bytesOf(4), sibling);
    expect(put.status).toBe(200);
    const view = await r.stub.releaseAssetUpload(begun.body.id, {
      principal: r.owner.principalId,
      grantId: agent.grantId,
    });
    expect(view.ok).toBe(true);
    const parts = [{ part_number: 1, etag: put.body.etag as string }];
    const bySibling = await complete(r, begun.body.id, parts, sibling);
    expect([bySibling.status, bySibling.body.code]).toEqual([409, "wrong_token"]);
    const byOwner = await complete(r, begun.body.id, parts, r.owner.token);
    expect([byOwner.status, byOwner.body.code]).toEqual([404, "upload_not_found"]);
    const done = await complete(r, begun.body.id, parts, agent.delegated);
    expect([done.status, done.body.state]).toEqual([200, "completed"]);
  });

  it("lets another token under the same grant abort the session", async () => {
    const agent = await agentFor(r.owner, ["contents:write"]);
    const sibling = await exchange(agent.own, agent.grantId);
    const begun = await begin(r, release, { name: "g", size: 4 }, agent.delegated);
    const ended = await abort(r, begun.body.id, sibling);
    expect([ended.status, ended.body.state]).toEqual([200, "aborted"]);
  });

  it("completes only with the token that began it, for another plain token of the user", async () => {
    const begun = await begin(r, release, { name: "a", size: 4 });
    const put = await putPart(begun.body.parts_url, 1, bytesOf(4), r.owner.token);
    const parts = [{ part_number: 1, etag: put.body.etag as string }];
    const writer = await scopedToken(r.owner.principalId, ["contents:write"]);
    const other = await complete(r, begun.body.id, parts, writer);
    expect([other.status, other.body.code]).toEqual([409, "wrong_token"]);
    const done = await complete(r, begun.body.id, parts);
    expect([done.status, done.body.state]).toEqual([200, "completed"]);
  });

  describe("over HTTP, for a token under another grant or none", () => {
    const notFound = [404, "upload_not_found"];
    const refused = { part: notFound, complete: notFound, abort: notFound };

    async function reachAll(uploadId: string, partsUrl: string, token: string) {
      const put = await putPart(partsUrl, 1, bytesOf(4), token);
      const parts = [{ part_number: 1, etag: "etag" }];
      const completed = await complete(r, uploadId, parts, token);
      const ended = await abort(r, uploadId, token);
      return {
        part: [put.status, put.body.code ?? null],
        complete: [completed.status, completed.body.code ?? null],
        abort: [ended.status, ended.body.code ?? null],
      };
    }

    async function completes(uploadId: string, partsUrl: string, token: string) {
      const put = await putPart(partsUrl, 1, bytesOf(4), token);
      expect(put.status).toBe(200);
      const done = await complete(
        r,
        uploadId,
        [{ part_number: 1, etag: put.body.etag as string }],
        token,
      );
      expect([done.status, done.body.state]).toEqual([200, "completed"]);
    }

    it("keeps an agent acting for the user out of the user's own session", async () => {
      const agent = await agentFor(r.owner, ["contents:write"]);
      const begun = await begin(r, release, { name: "u", size: 4 });
      expect(await reachAll(begun.body.id, begun.body.parts_url, agent.delegated)).toEqual(refused);
      await completes(begun.body.id, begun.body.parts_url, r.owner.token);
    });

    it("keeps the user out of a session their agent began for them", async () => {
      const agent = await agentFor(r.owner, ["contents:write"]);
      const begun = await begin(r, release, { name: "g", size: 4 }, agent.delegated);
      expect(await reachAll(begun.body.id, begun.body.parts_url, r.owner.token)).toEqual(refused);
      await completes(begun.body.id, begun.body.parts_url, agent.delegated);
    });

    it("keeps two grants of the same agent apart", async () => {
      const agent = await agentFor(r.owner, ["contents:write"]);
      const second = await delegate(r.owner, agent.handle, agent.own, {
        scopes: ["contents:write"],
      });
      const begun = await begin(r, release, { name: "g", size: 4 }, agent.delegated);
      expect(await reachAll(begun.body.id, begun.body.parts_url, second.delegated)).toEqual(
        refused,
      );
      await completes(begun.body.id, begun.body.parts_url, agent.delegated);
    });
  });

  it("takes the principal alone from a Worker of the release before", async () => {
    const agent = await agentFor(r.owner, ["contents:write"]);
    const begun = await begin(r, release, { name: "g", size: 4 }, agent.delegated);
    const id: string = begun.body.id;
    const caller = priorWorkerCaller(r.owner.principalId);
    expect(await r.stub.releaseAssetPartTarget(id, caller, 1, 4)).toMatchObject({ ok: true });
    expect(await r.stub.releaseAssetUpload(id, caller)).toMatchObject({
      ok: true,
      view: { state: "receiving" },
    });
    const stranger = await user();
    expect(
      await r.stub.releaseAssetUpload(id, priorWorkerCaller(stranger.principalId)),
    ).toMatchObject({
      ok: false,
      code: "upload_not_found",
    });
    expect(await r.stub.abortReleaseAsset(id, caller)).toMatchObject({
      ok: true,
      view: { state: "aborted" },
    });
  });
});

describe("a download", () => {
  it("keeps a draft's asset from a token that only reads", async () => {
    await upload(r, release, "a.bin", bytesOf(4));
    const reader = await scopedToken(r.owner.principalId, ["contents:read"]);
    expect((await download(reader)).status).toBe(404);
    expect((await download(r.owner.token)).status).toBe(200);
  });

  it("is refused to a stranger as if the repository weren't there", async () => {
    await upload(r, release, "a.bin", bytesOf(4));
    const stranger = await user();
    const res = await download(stranger.token);
    expect(res.status).toBe(404);
    expect((await res.json<{ code: string }>()).code).toBe("repo_not_found");
  });
});
