import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { expect, inject, vi } from "vitest";
import type { OrgDO } from "../../src/do/OrgDO.js";
import type { ExportStatus } from "../../src/do/org/export-job.js";
import type { RepoDO } from "../../src/do/RepoDO.js";
import { api, json, user, type Who } from "./api.js";
import { scopedToken } from "./principals.js";
import { type PushTarget, postPush } from "./push.js";
import { pushBody, ZERO } from "./push-fixtures.js";
import { bytesOf, draft, upload } from "./release-assets.js";
import type { ReleaseRepo } from "./releases.js";
import { newOrg } from "./runners.js";

const fx = inject("pushFixtures");

export type OrgStub = DurableObjectStub<OrgDO>;
export type Repo = { id: string; name: string; path: string; stub: DurableObjectStub<RepoDO> };

const clientAddresses = new WeakMap<Who, string>();

export async function call<T = { number?: number; id?: number }>(
  who: Who,
  method: string,
  route: string,
  body?: unknown,
): Promise<T> {
  let address = clientAddresses.get(who);
  if (!address) {
    address = `2001:db8::${crypto.randomUUID().slice(0, 4)}`;
    clientAddresses.set(who, address);
  }
  const res = await json<T>(api(method, route, who.token, body, address));
  expect(res.status, `${method} ${route}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body;
}

export async function orgRepo(owner: Who, login: string): Promise<Repo> {
  const made = await call<{ id: string; name: string }>(owner, "POST", `/orgs/${login}/repos`, {
    name: uniqueId("r"),
  });
  return {
    id: made.id,
    name: made.name,
    path: `/repos/${login}/${made.name}`,
    stub: env.REPO.getByName(made.id),
  };
}

/**
 * An organization with two repositories: one with branches, a tag, a pull
 * request from a fork and a published release holding an asset; one with
 * a single commit.
 */
export async function seed() {
  const owner = await user();
  const contributor = await user();
  const org = await newOrg(owner);
  const rich = await orgRepo(owner, org.login);
  const plain = await orgRepo(owner, org.login);
  const target: PushTarget = {
    repo: { id: rich.id, name: rich.name, stub: rich.stub },
    owner: {
      principalId: owner.principalId,
      token: await scopedToken(owner.principalId, [], "git"),
    },
    path: `/${org.login}/${rich.name}.git`,
  };
  const push = async (refs: { old: string; new: string; ref: string }[], pack: string) => {
    const pushed = await postPush(target, pushBody(refs, { pack }));
    expect(pushed.status).toBe(200);
  };
  await push(
    [
      { old: ZERO, new: fx.c1, ref: "refs/heads/main" },
      { old: ZERO, new: fx.c2, ref: "refs/heads/feature" },
    ],
    fx.packC2,
  );
  await push([{ old: ZERO, new: fx.tag, ref: "refs/tags/v1" }], fx.packTagOnC2);
  await call(owner, "PUT", `${rich.path}/collaborators/${contributor.handle}`, {
    permission: "pull",
  });
  await call(owner, "POST", `${rich.path}/issues`, { title: "One", body: "First" });
  const fork = await call<{ id: string; name: string }>(contributor, "POST", `${rich.path}/forks`, {
    name: uniqueId("fork"),
  });
  // A commit only the fork holds becomes the pull request's head.
  const forkPushed = await postPush(
    {
      repo: { id: fork.id, name: fork.name, stub: env.REPO.getByName(fork.id) },
      owner: {
        principalId: contributor.principalId,
        token: await scopedToken(contributor.principalId, [], "git"),
      },
      path: `/${contributor.handle}/${fork.name}.git`,
    },
    pushBody([{ old: fx.c2, new: fx.c3, ref: "refs/heads/feature" }], { pack: fx.packC3ThinOnC2 }),
  );
  expect(forkPushed.status).toBe(200);
  const forked = (
    await call<{ number: number }>(contributor, "POST", `${rich.path}/pulls`, {
      title: "From a fork",
      head: `${contributor.handle}:feature`,
      base: "main",
    })
  ).number;
  const r: ReleaseRepo = { owner, id: rich.id, name: rich.name, path: rich.path, stub: rich.stub };
  const release = await draft(r, "v1");
  const asset = bytesOf(1000, 7);
  const uploaded = await upload(r, release, "build.bin", asset);
  expect(uploaded.status, JSON.stringify(uploaded.body)).toBeLessThan(300);
  await call(owner, "PATCH", `${rich.path}/releases/${release}`, { draft: false });
  await call(owner, "POST", `${plain.path}/file-commits`, {
    branch: "main",
    message: "one",
    changes: [{ path: "a.txt", content: "one\n" }],
  });
  const stub = env.ORG.getByName(org.id) as OrgStub;
  const at = await runInDurableObject(stub, () => Date.now());
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  return { owner, contributor, org, rich, plain, forked, asset, stub };
}

export const start = (stub: OrgStub, owner: Who) =>
  runInDurableObject(stub, async (i: OrgDO) => {
    const started = await i.startExport({
      deploymentId: "test-deployment",
      requestedBy: owner.principalId,
    });
    if (!started.ok) throw new Error(started.code);
    return started.exportId;
  });

export const statusOf = (stub: OrgStub, exportId: string) =>
  runInDurableObject(stub, (i: OrgDO) => i.exportStatus(exportId) as ExportStatus);

/** Runs the account's alarm until the export finishes, moving the clock to each next due time. */
export async function drive(stub: OrgStub, exportId: string): Promise<ExportStatus> {
  for (let n = 0; n < 60; n++) {
    await runInDurableObject(stub, (i: OrgDO) => i.alarm());
    const status = await statusOf(stub, exportId);
    if (status.phase === "finished") return status;
    const next = await runInDurableObject(stub, (i: OrgDO) => i.jobs.nextAt());
    if (next !== null && next > Date.now()) vi.setSystemTime(next);
  }
  throw new Error(`export ${exportId} did not finish`);
}

/** `drive`, from within the account's object (so hooks may use its instance and storage). */
export async function driveIn(i: OrgDO, exportId: string): Promise<void> {
  for (let n = 0; n < 60 && i.exportStatus(exportId)?.phase !== "finished"; n++) {
    await i.alarm();
    const next = i.jobs.nextAt();
    if (next !== null && next > Date.now()) vi.setSystemTime(next);
  }
  if (i.exportStatus(exportId)?.phase !== "finished")
    throw new Error(`export ${exportId} did not finish`);
}
