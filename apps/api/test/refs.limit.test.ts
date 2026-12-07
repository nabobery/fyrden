import { env } from "cloudflare:workers";
import { oidToHex } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { api, json, user, type Who } from "./helpers/api.js";
import { scopedToken } from "./helpers/principals.js";
import { type PushTarget, postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("pushFixtures");

let owner: Who;
let repo: { id: string; name: string };
let path: string;

const stub = () => env.REPO.getByName(repo.id);
const setLimit = (limit: number) =>
  inRepo(stub(), (r) => {
    r.git.refStore.maxRefs = limit;
  });
const refNames = () => inRepo(stub(), (r) => [...r.git.refStore.readRefsSync().refs.keys()]);

async function push(
  commands: { old: string; new: string; ref: string }[],
  pack = fx.packEmpty,
  caps?: string[],
) {
  const target: PushTarget = {
    repo: { id: repo.id, name: repo.name, stub: stub() },
    owner: {
      principalId: owner.principalId,
      token: await scopedToken(owner.principalId, [], "git"),
    },
    path: `/${owner.handle}/${repo.name}.git`,
  };
  return (await postPush(target, pushBody(commands, { pack, ...(caps && { caps }) }))).report;
}

const LIMIT_NG = (ref: string, limit: number) =>
  `ng ${ref} the repository has reached its limit of ${limit} refs; delete refs to make room\n`;

beforeEach(async () => {
  owner = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
  const first = await push(
    [
      { old: ZERO, new: fx.c1, ref: "refs/heads/main" },
      { old: ZERO, new: fx.c2, ref: "refs/heads/feature" },
    ],
    fx.packC2,
  );
  expect(first).toContain("ok refs/heads/feature\n");
});

describe("pushing at the ref limit", () => {
  it("refuses a new ref past the limit and accepts the rest of a non-atomic push", async () => {
    await setLimit(2);
    const report = await push([
      { old: fx.c1, new: fx.c2, ref: "refs/heads/main" },
      { old: ZERO, new: fx.c1, ref: "refs/heads/third" },
    ]);
    expect(report).toContain("ok refs/heads/main\n");
    expect(report).toContain(LIMIT_NG("refs/heads/third", 2));
    const stored = await inRepo(stub(), (r) =>
      Object.fromEntries(
        [...r.git.refStore.readRefsSync().refs].map(([name, oid]) => [name, oidToHex(oid)]),
      ),
    );
    expect(stored).toEqual({ "refs/heads/feature": fx.c2, "refs/heads/main": fx.c2 });
  });

  it("refuses every ref of an atomic push that would add a ref past the limit", async () => {
    await setLimit(2);
    const report = await push(
      [
        { old: fx.c1, new: fx.c2, ref: "refs/heads/main" },
        { old: ZERO, new: fx.c1, ref: "refs/heads/third" },
      ],
      fx.packEmpty,
      ["report-status", "atomic", "object-format=sha1"],
    );
    expect(report.filter((l) => l.startsWith("ok "))).toEqual([]);
    expect(report).toContain(LIMIT_NG("refs/heads/third", 2));
    expect(report.some((l) => l.startsWith("ng refs/heads/main "))).toBe(true);
    expect((await refNames()).sort()).toEqual(["refs/heads/feature", "refs/heads/main"]);
  });

  it("keeps updates and deletions working above the limit, so a repository can recover", async () => {
    await setLimit(1);
    expect(await push([{ old: fx.c1, new: fx.c2, ref: "refs/heads/main" }])).toContain(
      "ok refs/heads/main\n",
    );
    expect(await push([{ old: ZERO, new: fx.c1, ref: "refs/heads/more" }])).toContain(
      LIMIT_NG("refs/heads/more", 1),
    );
    expect(await push([{ old: fx.c2, new: ZERO, ref: "refs/heads/feature" }])).toContain(
      "ok refs/heads/feature\n",
    );
    expect(await refNames()).toEqual(["refs/heads/main"]);
  });

  it("lets one of two concurrent pushes take the last free ref", async () => {
    await setLimit(3);
    const reports = await Promise.all([
      push([{ old: ZERO, new: fx.c1, ref: "refs/heads/x" }]),
      push([{ old: ZERO, new: fx.c1, ref: "refs/heads/y" }]),
    ]);
    const lines = reports.flat();
    expect(lines.filter((l) => /^ok refs\/heads\/[xy]\n$/.test(l))).toHaveLength(1);
    expect(
      lines.filter((l) => l === LIMIT_NG("refs/heads/x", 3) || l === LIMIT_NG("refs/heads/y", 3)),
    ).toHaveLength(1);
    expect(await refNames()).toHaveLength(3);
  });
});

describe("pull requests at the ref limit", () => {
  it("refuses opening one whose ref would pass the limit, opening nothing", async () => {
    await setLimit(2);
    const opened = await json<{ code?: string; message?: string }>(
      api("POST", `${path}/pulls`, owner.token, { title: "Change", head: "feature", base: "main" }),
    );
    expect(opened).toMatchObject({ status: 422, body: { code: "too_many_refs" } });
    const listed = await json<{ pull_requests: unknown[] }>(
      api("GET", `${path}/pulls`, owner.token),
    );
    expect(listed.body.pull_requests).toEqual([]);
    expect(await refNames()).not.toContain("refs/pull/1/head");

    await setLimit(3);
    expect(
      (
        await api("POST", `${path}/pulls`, owner.token, {
          title: "Change",
          head: "feature",
          base: "main",
        })
      ).status,
    ).toBe(201);
    expect(await refNames()).toContain("refs/pull/1/head");
  });
});
