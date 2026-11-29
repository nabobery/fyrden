// A job token's action grant: it reads the forge action repositories its task
// resolved, whatever the triggering actor's own role, and only while each is
// still as it was resolved: active, at the path the runner fetches (no
// redirect), in the same account, with no transfer since. A granted path that
// fails any of that is 404, never authorized another way.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { lsRefsHooks } from "../src/git/advertise.js";
import { fetchPlanHooks } from "../src/git/fetch/plan.js";
import { api } from "./helpers/api.js";
import { fetchBody, parseFetchResponse } from "./helpers/fetch-repo.js";
import { basic, ORIGIN } from "./helpers/git-http.js";
import {
  fetchTask,
  jobTokenOf,
  type OrgFixture,
  orgRepo,
  registerRunner,
  siblingRepo,
} from "./helpers/runners.js";
import { job, repoWithCommit, started, workflow } from "./helpers/runs.js";

type Grant = Record<string, { repoId: string; ownerId: string; lastTransfer: string | null }>;

async function grantedTask(f: OrgFixture, grant: Grant = {}) {
  const runner = await registerRunner(f.org.login, f.owner);
  await started(f, workflow(job("a")));
  const task = (await fetchTask(runner, 0)).task;
  if (!task) throw new Error("no task");
  await setGrant(task.id, grant);
  return { token: jobTokenOf(task), taskId: task.id };
}

const setGrant = (taskId: number, grant: Grant) =>
  env.DIRECTORY.prepare("UPDATE ci_job_tokens SET action_grant = ? WHERE task_id = ?")
    .bind(JSON.stringify(grant), taskId)
    .run();

const read = (path: string, token: string) =>
  exports.default.fetch(`${ORIGIN}/${path}/info/refs?service=git-upload-pack`, {
    headers: { Authorization: basic(token), "Git-Protocol": "version=2" },
  });

const statusOf = async (path: string, token: string) => (await read(path, token)).status;

const fold = (path: string) => path.toLowerCase();

const rename = async (owner: string, name: string, to: string, token: string) =>
  expect((await api("PATCH", `/repos/${owner}/${name}`, token, { name: to })).status).toBe(200);

const transfer = async (owner: string, name: string, to: string, token: string) =>
  expect(
    (await api("POST", `/repos/${owner}/${name}/transfer`, token, { new_owner: to })).status,
  ).toBe(200);

afterEach(() => {
  delete fetchPlanHooks.beforeSnapshot;
  delete lsRefsHooks.beforeSnapshot;
});

const pkt = (line: string) =>
  (new TextEncoder().encode(line).length + 4).toString(16).padStart(4, "0") + line;

const lsRefs = (path: string, token: string) =>
  exports.default.fetch(`${ORIGIN}/${path}.git/git-upload-pack`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-git-upload-pack-request",
      "Git-Protocol": "version=2",
      Authorization: basic(token),
    },
    body: [pkt("command=ls-refs\n"), pkt("object-format=sha1\n"), "0001", "0000"].join(""),
  });

const uploadPack = (path: string, token: string, want: string) =>
  exports.default.fetch(`${ORIGIN}/${path}.git/git-upload-pack`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-git-upload-pack-request",
      "Git-Protocol": "version=2",
      Authorization: basic(token),
    },
    body: fetchBody([`want ${want}`, "ofs-delta", "done"]),
  });

describe("a job token's action grant", () => {
  it("fetches a granted repository, and nothing once it moved while the fetch was planned", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    const path = `${f.org.login}/${tools.repo.name}`;
    const { token } = await grantedTask(f, {
      [fold(path)]: { repoId: tools.repo.id, ownerId: f.org.id, lastTransfer: null },
    });
    const served = await uploadPack(path, token, tools.sha);
    expect(served.status).toBe(200);
    expect(parseFetchResponse(new Uint8Array(await served.arrayBuffer())).pack).toBeDefined();

    fetchPlanHooks.beforeSnapshot = async () => {
      delete fetchPlanHooks.beforeSnapshot;
      await transfer(f.org.login, tools.repo.name, f.owner.handle, f.owner.token);
    };
    const moved = await uploadPack(path, token, tools.sha);
    expect(moved.status).toBe(404);
    expect(fetchPlanHooks.beforeSnapshot).toBeUndefined();
  });

  it("reads a granted repository the triggering actor has no role on; other tokens do not", async () => {
    const f = await orgRepo();
    const stranger = await repoWithCommit();
    const path = `${stranger.owner.handle}/${stranger.repo.name}`;
    const grant = {
      [fold(path)]: {
        repoId: stranger.repo.id,
        ownerId: stranger.owner.principalId,
        lastTransfer: null,
      },
    };
    const { token, taskId } = await grantedTask(f, grant);
    expect(await statusOf(path, token)).toBe(200);
    expect(await statusOf(path.toUpperCase(), token)).toBe(200);

    await setGrant(taskId, {});
    expect(await statusOf(path, token)).toBe(404);

    const other = await grantedTask(await siblingRepo(f));
    expect(await statusOf(path, other.token)).toBe(404);
  });

  it("is refused once the repository moved to another account, a stale cache notwithstanding", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    const path = `${f.org.login}/${tools.repo.name}`;
    const { token } = await grantedTask(f, {
      [fold(path)]: { repoId: tools.repo.id, ownerId: f.org.id, lastTransfer: null },
    });
    // Warms this isolate's directory cache with the repository at its path.
    expect(await statusOf(path, token)).toBe(200);
    expect(await statusOf(path, f.owner.token)).toBe(200);
    await transfer(f.org.login, tools.repo.name, f.owner.handle, f.owner.token);
    expect(await statusOf(path, token)).toBe(404);
    expect(await statusOf(`${f.owner.handle}/${tools.repo.name}`, token)).toBe(404);
  });

  it("is refused once the repository went away and came back", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    const path = `${f.org.login}/${tools.repo.name}`;
    const { token } = await grantedTask(f, {
      [fold(path)]: { repoId: tools.repo.id, ownerId: f.org.id, lastTransfer: null },
    });
    expect(await statusOf(path, token)).toBe(200);
    await transfer(f.org.login, tools.repo.name, f.owner.handle, f.owner.token);
    await transfer(f.owner.handle, tools.repo.name, f.org.login, f.owner.token);
    expect(await statusOf(path, f.owner.token)).toBe(200);
    expect(await statusOf(path, token)).toBe(404);
  });

  it("reads with a grant minted after its repository object was restored from before a transfer", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await transfer(f.org.login, tools.repo.name, f.owner.handle, f.owner.token);
    const settled = await env.DIRECTORY.prepare(
      "SELECT transfer_id FROM repo_transfers WHERE repo_id = ?",
    )
      .bind(tools.repo.id)
      .first<{ transfer_id: string }>();
    const stub = env.REPO.getByName(tools.repo.id);
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec("DELETE FROM ended_transfers");
    });
    await env.DIRECTORY.prepare(
      "UPDATE source_epochs SET epoch_gen = epoch_gen + 1 WHERE source_id = ?",
    )
      .bind(tools.repo.id)
      .run();
    await evictDurableObject(stub);
    await runInDurableObject(stub, (instance: RepoDO) => instance.checkEpoch());
    const path = `${f.owner.handle}/${tools.repo.name}`;
    const { token } = await grantedTask(f, {
      [fold(path)]: {
        repoId: tools.repo.id,
        ownerId: f.owner.principalId,
        lastTransfer: settled?.transfer_id ?? null,
      },
    });
    expect((await lsRefs(path, token)).status).toBe(200);
  });

  it("lists a granted repository's refs, and none once it moved before they were read", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    const path = `${f.org.login}/${tools.repo.name}`;
    const { token } = await grantedTask(f, {
      [fold(path)]: { repoId: tools.repo.id, ownerId: f.org.id, lastTransfer: null },
    });
    const listed = await lsRefs(path, token);
    expect(listed.status).toBe(200);
    expect(await listed.text()).toContain(tools.sha);
    lsRefsHooks.beforeSnapshot = async () => {
      delete lsRefsHooks.beforeSnapshot;
      await transfer(f.org.login, tools.repo.name, f.owner.handle, f.owner.token);
    };
    const moved = await lsRefs(path, token);
    expect(moved.status).toBe(404);
    expect(await moved.text()).not.toContain(tools.sha);
  });

  it("fetches nothing once the repository went away and came back while the fetch was planned", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    const path = `${f.org.login}/${tools.repo.name}`;
    const { token } = await grantedTask(f, {
      [fold(path)]: { repoId: tools.repo.id, ownerId: f.org.id, lastTransfer: null },
    });
    fetchPlanHooks.beforeSnapshot = async () => {
      delete fetchPlanHooks.beforeSnapshot;
      await transfer(f.org.login, tools.repo.name, f.owner.handle, f.owner.token);
      await transfer(f.owner.handle, tools.repo.name, f.org.login, f.owner.token);
    };
    expect((await uploadPack(path, token, tools.sha)).status).toBe(404);
  });

  it("is refused while a transfer moves the repository", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    const path = `${f.org.login}/${tools.repo.name}`;
    const { token } = await grantedTask(f, {
      [fold(path)]: { repoId: tools.repo.id, ownerId: f.org.id, lastTransfer: null },
    });
    expect(await statusOf(path, token)).toBe(200);
    await env.DIRECTORY.prepare(
      `INSERT INTO repo_transfers (repo_id, transfer_id, from_owner, from_name, to_owner,
         to_name, step, created_at, updated_at)
       SELECT id, ?2, owner_id, name, ?3, name, 'freeze', 0, 0 FROM repos WHERE id = ?1`,
    )
      .bind(tools.repo.id, uniqueId("xfer"), f.owner.principalId)
      .run();
    expect(await statusOf(path, token)).toBe(404);
  });

  it("is refused once the repository is deleted", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    const path = `${f.org.login}/${tools.repo.name}`;
    const { token } = await grantedTask(f, {
      [fold(path)]: { repoId: tools.repo.id, ownerId: f.org.id, lastTransfer: null },
    });
    expect(await statusOf(path, token)).toBe(200);
    expect((await api("DELETE", `/repos/${path}`, f.owner.token)).status).toBeLessThan(300);
    expect(await statusOf(path, token)).toBe(404);
  });

  it("is refused at the old path of a renamed repository, its own repository's too", async () => {
    const f = await orgRepo();
    const path = `${f.org.login}/${f.repo.name}`;
    // The run's own repository, which the token's repository list and the actor's role also reach.
    const { token } = await grantedTask(f, {
      [fold(path)]: { repoId: f.repo.id, ownerId: f.org.id, lastTransfer: null },
    });
    expect(await statusOf(path, token)).toBe(200);
    await rename(f.org.login, f.repo.name, uniqueId("moved"), f.owner.token);
    expect(await statusOf(path, f.owner.token)).toBe(200);
    expect(await statusOf(path, token)).toBe(404);
  });

  it("never serves one granted repository at another's path", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    const helper = await siblingRepo(f);
    const toolsPath = `${f.org.login}/${tools.repo.name}`;
    const helperPath = `${f.org.login}/${helper.repo.name}`;
    const { token } = await grantedTask(f, {
      [fold(toolsPath)]: { repoId: tools.repo.id, ownerId: f.org.id, lastTransfer: null },
      [fold(helperPath)]: { repoId: helper.repo.id, ownerId: f.org.id, lastTransfer: null },
    });
    await rename(f.org.login, tools.repo.name, uniqueId("away"), f.owner.token);
    await rename(f.org.login, helper.repo.name, tools.repo.name, f.owner.token);
    expect(await statusOf(toolsPath, token)).toBe(404);
  });

  it("answers an archive request with 404 before authenticating it", async () => {
    const f = await orgRepo();
    const { token } = await grantedTask(f);
    for (const ref of ["v1", "refs/heads/main", "a".repeat(40)]) {
      for (const auth of [basic(token), basic("not-a-token")]) {
        const res = await exports.default.fetch(
          `${ORIGIN}/${f.org.login}/${f.repo.name}/archive/${ref}.tar.gz`,
          { headers: { Authorization: auth } },
        );
        expect(res.status, ref).toBe(404);
      }
    }
  });
});

describe("a job token without a grant", () => {
  it("is unchanged: its run's repository only", async () => {
    const f = await orgRepo();
    const sibling = await siblingRepo(f);
    const { token } = await grantedTask(f);
    expect(await statusOf(`${f.org.login}/${f.repo.name}`, token)).toBe(200);
    expect(await statusOf(`${f.org.login}/${sibling.repo.name}`, token)).toBe(404);
  });
});
