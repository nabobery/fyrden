// The `GET /user/starred` continuation: sealed, bound to the caller, its
// credential and page size, good for an hour; it never tells which star the
// page stopped at. Cursors issued before it was sealed still continue.
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it, vi } from "vitest";
import { encodeSeekCursor } from "../src/ops/cursor.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { scopedToken } from "./helpers/principals.js";

interface Page {
  repos: { id: string; starred_at: number }[];
  next_cursor: string | null;
}

const page = (token: string, perPage: number, cursor?: string) => {
  const query = new URLSearchParams({ per_page: String(perPage) });
  if (cursor) query.set("cursor", cursor);
  return json<Page & { code?: string }>(api("GET", `/user/starred?${query}`, token));
};

/** `fan` stars a new private repository of `owner` per time, starred then. */
async function starred(owner: Who, fan: Who, times: readonly number[]): Promise<string[]> {
  const ids: string[] = [];
  for (const at of times) {
    const repo = await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("s") }),
    );
    const path = `/repos/${owner.handle}/${repo.body.name}`;
    await api("PUT", `${path}/collaborators/${fan.handle}`, owner.token, { permission: "pull" });
    expect(
      (await api("PUT", `/user/starred/${owner.handle}/${repo.body.name}`, fan.token)).status,
    ).toBe(200);
    await env.DIRECTORY.prepare("UPDATE stars SET created_at = ? WHERE user_id = ? AND repo_id = ?")
      .bind(at, fan.principalId, repo.body.id)
      .run();
    ids.push(repo.body.id);
  }
  return ids;
}

async function revoke(owner: Who, fan: Who, repoId: string) {
  const row = await env.DIRECTORY.prepare("SELECT name FROM repos WHERE id = ?")
    .bind(repoId)
    .first<{ name: string }>();
  await api(
    "DELETE",
    `/repos/${owner.handle}/${row?.name}/collaborators/${fan.handle}`,
    owner.token,
  );
}

/** What a cursor carries, read as text. */
const decoded = (cursor: string) => atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));

describe("the starred listing's cursor", () => {
  it("tells nothing of a repository the caller lost, and goes on past it", async () => {
    const [owner, fan] = [await user(), await user()];
    const [a, b, c] = await starred(owner, fan, [3000, 2000, 1000]);
    await revoke(owner, fan, b as string);
    const first = await page(fan.token, 2);
    expect(first.body.repos.map((r) => r.id)).toEqual([a]);
    const cursor = first.body.next_cursor as string;
    expect(cursor).toEqual(expect.any(String));
    expect(decoded(cursor)).not.toContain(b);
    expect(decoded(cursor)).not.toContain("2000");
    expect((await page(fan.token, 2, cursor)).body).toEqual({
      repos: [expect.objectContaining({ id: c })],
      next_cursor: null,
    });
  });

  it("moves on from a page whose every star the caller lost", async () => {
    const [owner, fan] = [await user(), await user()];
    const [a, b] = await starred(owner, fan, [2000, 1000]);
    await revoke(owner, fan, a as string);
    const first = await page(fan.token, 1);
    expect(first.body.repos).toEqual([]);
    const cursor = first.body.next_cursor as string;
    expect(decoded(cursor)).not.toContain(a);
    expect((await page(fan.token, 1, cursor)).body).toEqual({
      repos: [expect.objectContaining({ id: b })],
      next_cursor: null,
    });
  });

  it("is refused to another principal, another credential and another page size", async () => {
    const [owner, fan, other] = [await user(), await user(), await user()];
    await starred(owner, fan, [2000, 1000]);
    await starred(owner, other, [2000, 1000]);
    const cursor = (await page(fan.token, 1)).body.next_cursor as string;
    const fanOther = await scopedToken(fan.principalId, []);
    for (const [token, perPage] of [
      [other.token, 1],
      [fanOther, 1],
      [fan.token, 2],
    ] as const)
      expect(await page(token, perPage, cursor)).toMatchObject({
        status: 422,
        body: { code: "invalid_cursor" },
      });
    expect((await page(fan.token, 1, cursor)).status).toBe(200);
  });

  it("is refused after an hour", async () => {
    const [owner, fan] = [await user(), await user()];
    await starred(owner, fan, [2000, 1000]);
    const cursor = (await page(fan.token, 1)).body.next_cursor as string;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 60 * 60_000 - 1_000);
      expect((await page(fan.token, 1, cursor)).status).toBe(200);
      vi.setSystemTime(Date.now() + 2_000);
      expect(await page(fan.token, 1, cursor)).toMatchObject({
        status: 422,
        body: { code: "invalid_cursor" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still continues from a cursor issued before it was sealed, and seals the next", async () => {
    const [owner, fan] = [await user(), await user()];
    const [, b, c, d] = await starred(owner, fan, [4000, 3000, 2000, 1000]);
    const legacy = encodeSeekCursor({ at: 3000, id: b as string });
    const next = await page(fan.token, 1, legacy);
    expect(next.body.repos.map((r) => r.id)).toEqual([c]);
    const cursor = next.body.next_cursor as string;
    expect(decoded(cursor)).not.toContain(c);
    expect((await page(fan.token, 1, cursor)).body.repos.map((r) => r.id)).toEqual([d]);
  });

  it("fits the input's bound at its longest", async () => {
    const [owner, fan] = [await user(), await user()];
    // The largest star time a cursor can name, 16 digits.
    await starred(owner, fan, [9_007_199_254_740_990, 9_007_199_254_740_989]);
    const cursor = (await page(fan.token, 1)).body.next_cursor as string;
    expect((await page(fan.token, 1, cursor)).status).toBe(200);
  });
});
