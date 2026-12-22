// `grants.list` names a grant's repositories only while the caller can still
// read them: a deleted repository, or one whose access was taken away, is
// listed by id alone, and so is one whose ownership a transfer moved across the check.
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { afterEach, describe, expect, it } from "vitest";
import { grantHooks } from "../src/accounts/delegation.js";
import { api, json, user, type Who } from "./helpers/api.js";

afterEach(() => {
  delete grantHooks.afterNameChecks;
});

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

const startTransfer = (repo: { id: string; name: string }, from: Who, to: Who, step: string) =>
  env.DIRECTORY.prepare(
    `INSERT INTO repo_transfers (repo_id, transfer_id, from_owner, from_name, to_owner, to_name,
       step, requested_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
  )
    .bind(
      repo.id,
      uniqueId("trf"),
      from.principalId,
      repo.name,
      to.principalId,
      repo.name,
      step,
      from.principalId,
    )
    .run();

async function grantOver(owner: Who, repos: readonly { full: string }[]) {
  const agent = await newAgent(owner);
  expect(
    (
      await api("POST", "/grants", owner.token, {
        agent,
        scopes: ["contents:read"],
        repositories: repos.map((r) => r.full),
      })
    ).status,
  ).toBe(201);
}

async function sharedWith(owner: Who, reader: Who) {
  const repo = await newRepo(owner);
  expect(
    (
      await api("PUT", `/repos/${repo.full}/collaborators/${reader.handle}`, owner.token, {
        permission: "pull",
      })
    ).status,
  ).toBe(200);
  return repo;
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

  it("are null while a transfer is moving them, the others still named", async () => {
    const ada = await user();
    const bob = await user();
    const own = await newRepo(ada);
    const ownMoving = await newRepo(ada);
    const shared = await sharedWith(bob, ada);
    const sharedMoving = await sharedWith(bob, ada);
    await grantOver(ada, [own, ownMoving, shared, sharedMoving]);
    await startTransfer(ownMoving, ada, bob, "grants");
    await startTransfer(sharedMoving, bob, ada, "repo");

    const [grant] = await listed(ada);
    expect(grant?.repositories).toEqual([own.id, ownMoving.id, shared.id, sharedMoving.id]);
    expect(grant?.repository_targets).toEqual([
      { id: own.id, full_name: own.full },
      { id: ownMoving.id, full_name: null },
      { id: shared.id, full_name: shared.full },
      { id: sharedMoving.id, full_name: null },
    ]);
  });

  it("are null when a transfer started across the access check, even one that came back", async () => {
    const ada = await user();
    const bob = await user();
    const own = await newRepo(ada);
    const shared = await sharedWith(bob, ada);
    const away = await sharedWith(bob, ada);
    await grantOver(ada, [own, shared, away]);
    grantHooks.afterNameChecks = async () => {
      delete grantHooks.afterNameChecks;
      await startTransfer(away, bob, bob, "done");
    };

    const [grant] = await listed(ada);
    expect(grant?.repository_targets).toEqual([
      { id: own.id, full_name: own.full },
      { id: shared.id, full_name: shared.full },
      { id: away.id, full_name: null },
    ]);
    const [again] = await listed(ada);
    expect(again?.repository_targets?.[2]).toEqual({ id: away.id, full_name: away.full });
  });

  it("are null when a transfer under way at the access check finishes before it is re-read", async () => {
    const ada = await user();
    const bob = await user();
    const shared = await sharedWith(bob, ada);
    const finishing = await sharedWith(bob, ada);
    await grantOver(ada, [shared, finishing]);
    await startTransfer(finishing, bob, bob, "repo");
    grantHooks.afterNameChecks = async () => {
      delete grantHooks.afterNameChecks;
      await env.DIRECTORY.prepare("UPDATE repo_transfers SET step = 'done' WHERE repo_id = ?")
        .bind(finishing.id)
        .run();
    };

    const [grant] = await listed(ada);
    expect(grant?.repository_targets).toEqual([
      { id: shared.id, full_name: shared.full },
      { id: finishing.id, full_name: null },
    ]);
  });

  it("are null when renamed across the access check", async () => {
    const ada = await user();
    const bob = await user();
    const shared = await sharedWith(bob, ada);
    const renamed = await sharedWith(bob, ada);
    await grantOver(ada, [shared, renamed]);
    grantHooks.afterNameChecks = async () => {
      delete grantHooks.afterNameChecks;
      await env.DIRECTORY.prepare("UPDATE repos SET name_gen = name_gen + 1 WHERE id = ?")
        .bind(renamed.id)
        .run();
    };

    const [grant] = await listed(ada);
    expect(grant?.repository_targets).toEqual([
      { id: shared.id, full_name: shared.full },
      { id: renamed.id, full_name: null },
    ]);
  });
});
