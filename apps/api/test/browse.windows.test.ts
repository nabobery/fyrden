// A file's lines through the contents API (`start_line`, `max_lines`), and
// a tree listed in pages across nested directories in git's order, on a
// repository written through the file-commits API.

import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createClockBlockCache } from "@fyrden/adapters-cloudflare";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { RepoBrowse } from "../src/do/repo/browse.js";
import { CONTENTS_POLICY, contents, lineWindow } from "../src/do/repo/contents.js";
import { api, json, user } from "./helpers/api.js";
import { inRepo } from "./helpers/repo-git.js";

type Who = Awaited<ReturnType<typeof user>>;

let owner: Who;
let path: string;
let repoId: string;

const encoder = new TextEncoder();
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const utf8 = (base64: string) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytesOf(base64));

const hundred = (i: number) => `${String(i).padStart(5, "0")} ${"x".repeat(93)}\n`;
const LONG_LINES = Array.from({ length: 2000 }, (_, i) => hundred(i + 1)).join("");
const WIDE = `a${"é".repeat(40_000)}\nnext\n`;
const LARGE = Array.from({ length: 12_000 }, (_, i) => hundred(i + 1)).join("");

beforeAll(async () => {
  owner = await user();
  const repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  repoId = repo.id;
  path = `/repos/${owner.handle}/${repo.name}`;
  const text = (p: string, content: string) => ({ path: p, content });
  const raw = (p: string, bytes: Uint8Array) => ({
    path: p,
    content: b64(bytes),
    encoding: "base64",
  });
  const made = await json(
    api("POST", `${path}/file-commits`, owner.token, {
      message: "files",
      changes: [
        text("three.txt", "l1\nl2\nl3\n"),
        text("open.txt", "a\nb"),
        text("empty.txt", ""),
        text("crlf.txt", "one\r\ntwo\r\n"),
        text("long.txt", LONG_LINES),
        text("wide.txt", WIDE),
        text("large.txt", LARGE),
        raw("latin1.txt", Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x32, 0x0a])),
        raw("nul.bin", Uint8Array.from([0x61, 0x00, 0x0a, 0x62])),
        // git orders a directory `a` as `a/`: after `a.b`, before `a0`.
        text("a.b", "1\n"),
        text("a/b/c.txt", "2\n"),
        text("a/b.txt", "3\n"),
        text("a/b/d/e.txt", "4\n"),
        text("a0", "5\n"),
      ],
    }),
  );
  expect(made.status).toBe(201);
});

type FileWindow = {
  type: string;
  content: string;
  encoding: string;
  size: number;
  start_line?: number;
  end_line?: number;
  total_lines?: number;
  truncated?: boolean;
  code?: string;
};

const read = (file: string, query: Record<string, string | number> = {}) =>
  json<FileWindow>(
    api(
      "GET",
      `${path}/contents/${file}?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))}`,
      owner.token,
    ),
  );

describe("line windows", () => {
  it("reads the lines asked for, and counts every line of the file", async () => {
    const two = await read("three.txt", { start_line: 2, max_lines: 1 });
    expect(two.body).toMatchObject({
      type: "file",
      encoding: "base64",
      size: 9,
      start_line: 2,
      end_line: 2,
      total_lines: 3,
      truncated: false,
    });
    expect(utf8(two.body.content)).toBe("l2\n");
    expect(utf8((await read("three.txt", { start_line: 2 })).body.content)).toBe("l2\nl3\n");
    const first = await read("three.txt", { max_lines: 2 });
    expect(first.body).toMatchObject({ start_line: 1, end_line: 2 });
    expect(utf8(first.body.content)).toBe("l1\nl2\n");
    // Lines end at a line feed; a carriage return stays in the line.
    expect(utf8((await read("crlf.txt", { start_line: 2 })).body.content)).toBe("two\r\n");
  });

  it("counts a last line without a line feed, none in an empty file, and none past the end", async () => {
    const open = await read("open.txt", { start_line: 2 });
    expect(open.body).toMatchObject({ end_line: 2, total_lines: 2, truncated: false });
    expect(utf8(open.body.content)).toBe("b");
    expect((await read("empty.txt", { start_line: 1 })).body).toMatchObject({
      content: "",
      start_line: 1,
      end_line: 0,
      total_lines: 0,
      truncated: false,
    });
    expect((await read("three.txt", { start_line: 9, max_lines: 5 })).body).toMatchObject({
      content: "",
      start_line: 9,
      end_line: 8,
      total_lines: 3,
      truncated: false,
    });
  });

  it("holds at most 64 KiB of the file's bytes, ending at a whole line", async () => {
    const window = await read("long.txt", { start_line: 3 });
    const fit = Math.floor(CONTENTS_POLICY.maxWindowBytes / 100);
    expect(window.body).toMatchObject({
      start_line: 3,
      end_line: 2 + fit,
      total_lines: 2000,
      truncated: true,
    });
    const bytes = bytesOf(window.body.content);
    expect(bytes.length).toBe(fit * 100);
    expect(bytes.length).toBeLessThanOrEqual(CONTENTS_POLICY.maxWindowBytes);
    expect(new TextDecoder().decode(bytes)).toBe(LONG_LINES.slice(200, 200 + fit * 100));
    expect((await read("long.txt", { start_line: 3, max_lines: 10 })).body).toMatchObject({
      end_line: 12,
      truncated: false,
    });
  });

  it("cuts a line larger than the window at the start of a UTF-8 character", async () => {
    const window = await read("wide.txt", { max_lines: 2 });
    expect(window.body).toMatchObject({
      start_line: 1,
      end_line: 1,
      total_lines: 2,
      truncated: true,
    });
    const text = utf8(window.body.content);
    expect(encoder.encode(text).length).toBe(CONTENTS_POLICY.maxWindowBytes - 1);
    expect(WIDE.startsWith(text)).toBe(true);
  });

  it("reads lines of a file larger than a whole answer carries", async () => {
    expect((await read("large.txt")).body).toMatchObject({ encoding: "none", content: "" });
    const window = await read("large.txt", { start_line: 11_999 });
    expect(window.body).toMatchObject({
      encoding: "base64",
      size: LARGE.length,
      end_line: 12_000,
      total_lines: 12_000,
      truncated: false,
    });
    expect(utf8(window.body.content)).toBe(hundred(11_999) + hundred(12_000));
  });

  it("gives bytes that are not UTF-8 as they are, and refuses a binary file", async () => {
    const latin1 = await read("latin1.txt", { max_lines: 1 });
    expect(bytesOf(latin1.body.content)).toEqual(Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    expect(latin1.body).toMatchObject({ total_lines: 2, end_line: 1 });
    expect(await read("nul.bin", { start_line: 1 })).toMatchObject({
      status: 422,
      body: { code: "binary_file" },
    });
  });

  it("refuses a directory, and a file over the window's file limit", async () => {
    expect(await read("a", { start_line: 1 })).toMatchObject({
      status: 422,
      body: { code: "not_a_file" },
    });
    expect((await read("three.txt", { start_line: 0 })).body.code).toBe("invalid_input");
    expect((await read("three.txt", { max_lines: 70_000 })).body.code).toBe("invalid_input");
    const small = await inRepo(env.REPO.getByName(repoId), async ({ git }) => {
      const b = new RepoBrowse({ git, memoryBlocks: createClockBlockCache() });
      try {
        return await contents(
          b,
          { path: "three.txt", limit: 1, window: { start: 1 } },
          { maxWindowFileBytes: 8, maxWindowBytes: CONTENTS_POLICY.maxWindowBytes },
        );
      } finally {
        b.close();
      }
    });
    expect(small).toMatchObject({ ok: false, status: 422, code: "too_large" });
  });

  it("asks to try again when an earlier object answers without the window, a file or not", async () => {
    // An earlier object (while a deploy rolls out) ignores the window it is sent.
    const earlier = new Proxy(env.REPO, {
      get(target, prop) {
        if (prop === "getByName")
          return (name: string) =>
            new Proxy(target.getByName(name), {
              get(inner, key) {
                if (key === "readerOf")
                  return (id: string, owner: string) => inner.readerOf(id, owner);
                const method = Reflect.get(inner, key);
                if (key !== "browseContents") return method;
                return ({ window: _, ...input }: { window?: unknown }) => method(input);
              },
            });
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    for (const at of ["three.txt", "a"]) {
      const res = await createApp().fetch(
        new Request(`https://fyrden.test/api${path}/contents/${at}?start_line=2`, {
          headers: { Authorization: `Bearer ${owner.token}` },
        }),
        new Proxy(env, { get: (t, key) => (key === "REPO" ? earlier : Reflect.get(t, key)) }),
        createExecutionContext(),
      );
      expect([at, res.status]).toEqual([at, 409]);
      expect(((await res.json()) as { code: string }).code).toBe("busy");
    }
  });

  it("cuts windows as the description says", () => {
    const of = (text: string, start: number, max: number | undefined, cap: number) => {
      const cut = lineWindow(encoder.encode(text), { start, ...(max && { max }) }, cap);
      return [new TextDecoder().decode(cut.bytes), cut.lines, cut.totalLines, cut.truncated];
    };
    expect(of("a\nb\nc", 1, undefined, 100)).toEqual(["a\nb\nc", 3, 3, false]);
    expect(of("a\nb\nc", 3, 1, 100)).toEqual(["c", 1, 3, false]);
    expect(of("a\nb\nc\n", 2, undefined, 2)).toEqual(["b\n", 1, 3, true]);
    expect(of("abc\nd\n", 1, undefined, 2)).toEqual(["ab", 1, 2, true]);
    expect(of("\n\n\n", 2, 5, 100)).toEqual(["\n\n", 2, 3, false]);
    expect(of("", 1, 1, 100)).toEqual(["", 0, 0, false]);
  });
});

describe("tree pages", () => {
  it("goes on across nested directories in git's order, with and without directories", async () => {
    const whole = await json<{ tree: { path: string; type: string }[] }>(
      api("GET", `${path}/git/trees/main?recursive=1`, owner.token),
    );
    const order = whole.body.tree.map((e) => e.path);
    expect(order.indexOf("a.b")).toBeLessThan(order.indexOf("a"));
    expect(order.indexOf("a/b/d/e.txt")).toBeLessThan(order.indexOf("a0"));
    for (const includeDirs of ["1", "0"])
      for (const perPage of [1, 2, 3]) {
        const listed: string[] = [];
        let cursor: string | null = null;
        for (let n = 0; n < 100; n++) {
          const query = new URLSearchParams({
            recursive: "1",
            include_dirs: includeDirs,
            per_page: String(perPage),
            prefix: "a",
          });
          if (cursor) query.set("cursor", cursor);
          const page = await json<{ tree: { path: string }[]; next_cursor: string | null }>(
            api("GET", `${path}/git/trees/main?${query}`, owner.token),
          );
          listed.push(...page.body.tree.map((e) => e.path));
          cursor = page.body.next_cursor;
          if (!cursor) break;
        }
        expect(listed, `${includeDirs} ${perPage}`).toEqual(
          whole.body.tree
            .filter((e) => e.path.startsWith("a/") && (includeDirs === "1" || e.type !== "tree"))
            .map((e) => e.path),
        );
      }
  });
});
