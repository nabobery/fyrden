// `grants.list` names a grant's repositories only while the caller can still
// read them: a deleted repository, or one whose access was taken away, is
// listed by id alone.
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { api, json, user, type Who } from "./helpers/api.js";

type Listed = {
  grants: {
    id: string;
    repositories: string[] | null;
    repository_targets: { id: string; full_name: string | null }[] | null;
  }[];
};

async function newRepo(who: Who) {
  const made = await json<{ id: string; name: string }>(
    api("POST", "/user/repos", who.token, { name: uniqueId("r") }),
  );
  expect(made.status).toBe(201);
  return { ...made.body, full: `${who.handle}/${made.body.name}` };
}

async function newAgent(owner: Who) {
  const made = await json<{ handle: string }>(
    api("POST", "/agents", owner.token, { handle: uniqueId("bot").slice(0, 39) }),
  );
  expect(made.status).toBe(201);
  return made.body.handle;
}

const listed = async (who: Who) => {
  const got = await json<Listed>(api("GET", "/grants", who.token));
  expect(got.status).toBe(200);
  return got.body.grants;
};

describe("a listed grant's repositories", () => {
  it("are named while readable, and null once deleted or no longer readable", async () => {
    const ada = await user();
    const bob = await user();
    const own = await newRepo(ada);
    const gone = await newRepo(ada);
    const shared = await newRepo(bob);
    expect(
      (
        await api("PUT", `/repos/${shared.full}/collaborators/${ada.handle}`, bob.token, {
          permission: "pull",
        })
      ).status,
    ).toBe(200);
    const agent = await newAgent(ada);
    const made = await json<{ id: string }>(
      api("POST", "/grants", ada.token, {
        agent,
        scopes: ["contents:read"],
        repositories: [own.full, shared.full, gone.full],
      }),
    );
    expect(made.status).toBe(201);

    const [before] = await listed(ada);
    expect(before?.repositories).toEqual([own.id, shared.id, gone.id]);
    expect(before?.repository_targets).toEqual([
      { id: own.id, full_name: own.full },
      { id: shared.id, full_name: shared.full },
      { id: gone.id, full_name: gone.full },
    ]);

    expect(
      (await api("DELETE", `/repos/${shared.full}/collaborators/${ada.handle}`, bob.token)).status,
    ).toBe(200);
    expect((await api("DELETE", `/repos/${gone.full}`, ada.token)).status).toBe(200);

    const [after] = await listed(ada);
    expect(after?.repositories).toEqual([own.id, shared.id, gone.id]);
    expect(after?.repository_targets).toEqual([
      { id: own.id, full_name: own.full },
      { id: shared.id, full_name: null },
      { id: gone.id, full_name: null },
    ]);
  });

  it("are null for a grant over every repository", async () => {
    const ada = await user();
    const agent = await newAgent(ada);
    expect(
      (await api("POST", "/grants", ada.token, { agent, scopes: ["contents:read"] })).status,
    ).toBe(201);
    const [grant] = await listed(ada);
    expect(grant?.repositories).toBeNull();
    expect(grant?.repository_targets).toBeNull();
  });

  it("are not named to a token that may not read repositories", async () => {
    const ada = await user();
    const own = await newRepo(ada);
    const agent = await newAgent(ada);
    expect(
      (
        await api("POST", "/grants", ada.token, {
          agent,
          scopes: ["contents:read"],
          repositories: [own.full],
        })
      ).status,
    ).toBe(201);
    const narrow = await json<{ token: string }>(
      api("POST", "/user/tokens", ada.token, { name: uniqueId("t"), scopes: ["grants:read"] }),
    );
    expect(narrow.status).toBe(201);
    const got = await json<Listed>(api("GET", "/grants", narrow.body.token));
    expect(got.status).toBe(200);
    expect(got.body.grants[0]?.repository_targets).toEqual([{ id: own.id, full_name: null }]);
  });
  it("end a page before it authorizes more than its budget, every grant on the next", async () => {
    const ada = await user();
    const owners = await Promise.all(Array.from({ length: 12 }, () => user()));
    const repos = (
      await Promise.all(
        owners.map(async (o) => {
          const theirs = [];
          for (let i = 0; i < 10; i++) {
            const r = await newRepo(o);
            expect(
              (
                await api("PUT", `/repos/${r.full}/collaborators/${ada.handle}`, o.token, {
                  permission: "pull",
                })
              ).status,
            ).toBe(200);
            theirs.push(r);
          }
          return theirs;
        }),
      )
    ).flat();
    const agent = await newAgent(ada);
    for (const half of [repos.slice(0, 60), repos.slice(60)])
      expect(
        (
          await api("POST", "/grants", ada.token, {
            agent,
            scopes: ["contents:read"],
            repositories: half.map((r) => r.full),
          })
        ).status,
      ).toBe(201);

    const first = await json<Listed & { next_cursor: string | null }>(
      api("GET", "/grants", ada.token),
    );
    expect(first.body.grants).toHaveLength(1);
    expect(first.body.next_cursor).not.toBeNull();
    const second = await json<Listed & { next_cursor: string | null }>(
      api("GET", `/grants?cursor=${encodeURIComponent(first.body.next_cursor ?? "")}`, ada.token),
    );
    expect(second.body.grants).toHaveLength(1);
    expect(second.body.next_cursor).toBeNull();
    const named = [...first.body.grants, ...second.body.grants].flatMap(
      (g) => g.repository_targets ?? [],
    );
    expect(named.map((t) => t.full_name).sort()).toEqual(repos.map((r) => r.full).sort());
  });
});
