import { describe, expect, it } from "vitest";
import { allPages } from "../git/lib/pager.ts";

type Page = { readonly n: number; readonly next_cursor: string | null };

describe("allPages", () => {
  it("follows each next_cursor until there is none", async () => {
    const asked: (string | undefined)[] = [];
    const pages = await allPages(async (cursor): Promise<Page> => {
      asked.push(cursor);
      const n = cursor === undefined ? 0 : Number(cursor);
      return { n, next_cursor: n < 2 ? String(n + 1) : null };
    });
    expect(asked).toEqual([undefined, "1", "2"]);
    expect(pages?.map((p) => p.n)).toEqual([0, 1, 2]);
  });

  it("stops at an empty cursor too", async () => {
    const pages = await allPages(async (): Promise<Page> => ({ n: 0, next_cursor: "" }));
    expect(pages).toHaveLength(1);
  });

  it.each([undefined, 2, {}])("throws on a next_cursor of %j instead of using it", async (bad) => {
    const asked: (string | undefined)[] = [];
    await expect(
      allPages(async (cursor) => {
        asked.push(cursor);
        return { n: 0, next_cursor: bad } as unknown as Page;
      }),
    ).rejects.toThrow(/page 1 of the listing has no next_cursor string or null/);
    expect(asked).toEqual([undefined]);
  });

  it("is undefined when a page could not be read", async () => {
    const pages = await allPages(
      async (cursor): Promise<Page | undefined> =>
        cursor === undefined ? { n: 0, next_cursor: "a" } : undefined,
    );
    expect(pages).toBeUndefined();
  });

  it("throws when a cursor comes back, instead of reading the loop forever", async () => {
    let asks = 0;
    const cursors = ["a", "b", "a", "b", "a", "b", "a", "b", null];
    await expect(
      allPages(async (): Promise<Page> => ({ n: asks, next_cursor: cursors[asks++] ?? null })),
    ).rejects.toThrow(/cursor it gave before, after 3 pages/);
    expect(asks).toBe(3);
  });
});
