import { type Oid, oidFromBytes, type RefUpdate } from "@fyrden/git-core";
import { describe, expect, it } from "vitest";
import { MAX_REFS, type RepoGitStorage } from "../../src/git/index.js";
import { inProbe, newProbe } from "./harness.js";

const oid = (n: number): Oid => oidFromBytes(new Uint8Array(20).fill(n));
const create = (name: string, n = 1): RefUpdate => ({ name, oldOid: null, newOid: oid(n) });

function commit(git: RepoGitStorage, refUpdates: RefUpdate[]) {
  return git.refStore.commitSync({
    addPacks: [],
    removePacks: [],
    refUpdates,
    expectedVersion: git.refStore.state().version,
  });
}

const names = (git: RepoGitStorage) => [...git.refStore.readRefsSync().refs.keys()];
const reflogRows = (git: RepoGitStorage) =>
  git.context.storage.sql.exec("SELECT count(*) AS n FROM reflog").one().n;

describe("SqliteRefStore ref limit", () => {
  it("defaults to the documented limit", async () => {
    const { stub } = await newProbe();
    expect(await inProbe(stub, ({ git }) => git.refStore.maxRefs)).toBe(MAX_REFS);
    expect(MAX_REFS).toBe(20_000);
  });

  it("fills the repository up to the limit and refuses one ref more, writing nothing", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, ({ git }) => {
      git.refStore.maxRefs = 3;
      const filled = commit(git, [create("refs/heads/a"), create("refs/heads/b")]);
      const last = commit(git, [create("refs/tags/c")]);
      const versionBefore = git.refStore.state().version;
      const reflogBefore = reflogRows(git);
      const over = commit(git, [create("refs/heads/d")]);
      return {
        filled,
        last,
        over,
        version: [versionBefore, git.refStore.state().version],
        reflog: [reflogBefore, reflogRows(git)],
        names: names(git),
      };
    });
    expect(result.filled.ok).toBe(true);
    expect(result.last.ok).toBe(true);
    expect(result.over).toEqual({ ok: false, reason: "ref-limit", limit: 3 });
    expect(result.version[1]).toBe(result.version[0]);
    expect(result.reflog[1]).toBe(result.reflog[0]);
    expect(result.names).toEqual(["refs/heads/a", "refs/heads/b", "refs/tags/c"]);
  });

  it("refuses a single commit that creates more refs than remain, all of it", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, ({ git }) => {
      git.refStore.maxRefs = 2;
      const over = commit(git, [
        create("refs/heads/a"),
        create("refs/heads/b"),
        create("refs/heads/c"),
      ]);
      return { over, names: names(git) };
    });
    expect(result.over).toEqual({ ok: false, reason: "ref-limit", limit: 2 });
    expect(result.names).toEqual([]);
  });

  it("keeps deletions, updates and renames working once a repository is over the limit", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, ({ git }) => {
      commit(git, [create("refs/heads/a"), create("refs/heads/b"), create("refs/heads/c")]);
      git.refStore.maxRefs = 1;
      const update = commit(git, [{ name: "refs/heads/a", oldOid: oid(1), newOid: oid(2) }]);
      const rename = commit(git, [
        { name: "refs/heads/b", oldOid: oid(1), newOid: null },
        create("refs/heads/b2"),
      ]);
      const grow = commit(git, [
        { name: "refs/heads/c", oldOid: oid(1), newOid: null },
        create("refs/heads/x"),
        create("refs/heads/y"),
      ]);
      const deletion = commit(git, [{ name: "refs/heads/c", oldOid: oid(1), newOid: null }]);
      return { update, rename, grow, deletion, names: names(git) };
    });
    expect(result.update.ok).toBe(true);
    expect(result.rename.ok).toBe(true);
    expect(result.grow).toEqual({ ok: false, reason: "ref-limit", limit: 1 });
    expect(result.deletion.ok).toBe(true);
    expect(result.names).toEqual(["refs/heads/a", "refs/heads/b2"]);
  });

  it("counts the refs the server derives with the request's own", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, ({ git }) => {
      git.refStore.maxRefs = 2;
      git.refStore.deriveUpdates = (updates) =>
        updates
          .filter((u) => u.name === "refs/heads/feature" && u.newOid !== null)
          .map((u) => ({ name: "refs/pull/1/head", newOid: u.newOid as Oid, follows: u.name }));
      commit(git, [create("refs/heads/main")]);
      const over = commit(git, [create("refs/heads/feature")]);
      git.refStore.deriveUpdates = undefined;
      return { over, names: names(git) };
    });
    expect(result.over).toEqual({ ok: false, reason: "ref-limit", limit: 2 });
    expect(result.names).toEqual(["refs/heads/main"]);
  });

  it("does not count HEAD", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, ({ git }) => {
      git.refStore.maxRefs = 1;
      git.refStore.setHead("refs/heads/main");
      return commit(git, [create("refs/heads/main")]);
    });
    expect(result.ok).toBe(true);
  });

  it("lets only one of two creations at the boundary in", async () => {
    const { stub } = await newProbe();
    await inProbe(stub, ({ git }) => {
      git.refStore.maxRefs = 2;
      commit(git, [create("refs/heads/main")]);
    });
    const attempt = (name: string) =>
      inProbe(stub, ({ git }) => {
        git.refStore.maxRefs = 2;
        for (;;) {
          const result = commit(git, [create(name)]);
          if (result.ok || result.reason !== "version-conflict") return result;
        }
      });
    const results = await Promise.all([attempt("refs/heads/x"), attempt("refs/heads/y")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "ref-limit", limit: 2 }]);
    expect(await inProbe(stub, ({ git }) => names(git).length)).toBe(2);
  });

  it("counts the refs once across many commits that add them", async () => {
    const { stub } = await newProbe();
    const counts = await inProbe(stub, ({ git }) => {
      const { sql } = git.context.storage;
      const exec = sql.exec.bind(sql);
      let countQueries = 0;
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        if (/count\(\*\)/i.test(query) && /FROM refs/.test(query)) countQueries++;
        return exec(query, ...bindings);
      }) as typeof sql.exec;
      try {
        git.refStore.maxRefs = 10;
        const results = Array.from({ length: 10 }, (_, i) =>
          commit(git, [create(`refs/heads/b${i}`)]),
        );
        const over = commit(git, [create("refs/heads/over")]);
        return { ok: results.filter((r) => r.ok).length, over, countQueries };
      } finally {
        sql.exec = exec;
      }
    });
    expect(counts).toEqual({
      ok: 10,
      over: { ok: false, reason: "ref-limit", limit: 10 },
      countQueries: 1,
    });
  });

  it("counts again after a commit is rolled back by an enclosing transaction", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, ({ git }) => {
      git.refStore.maxRefs = 3;
      commit(git, [create("refs/heads/main")]);
      const before = git.refStore.state().version;
      const rollback = new Error("rolled back");
      let inner: ReturnType<typeof commit> | undefined;
      let thrown: unknown;
      try {
        git.context.storage.transactionSync(() => {
          inner = commit(git, [create("refs/heads/a"), create("refs/heads/b")]);
          throw rollback;
        });
      } catch (error) {
        thrown = error;
      }
      const afterRollback = git.refStore.state().version;
      const update = commit(git, [{ name: "refs/heads/main", oldOid: oid(1), newOid: oid(2) }]);
      const fill = commit(git, [create("refs/heads/c"), create("refs/heads/d")]);
      return {
        inner,
        rolledBack: thrown === rollback,
        versions: [before, afterRollback, git.refStore.state().version],
        update: update.ok,
        fill,
        names: names(git),
      };
    });
    expect(result.inner).toEqual({ ok: true, version: 2 });
    expect(result.rolledBack).toBe(true);
    expect(result.versions).toEqual([1, 1, 3]);
    expect(result.update).toBe(true);
    expect(result.fill.ok).toBe(true);
    expect(result.names).toEqual(["refs/heads/c", "refs/heads/d", "refs/heads/main"]);
  });

  it("refuses through the port's commit with an error", async () => {
    const { stub } = await newProbe();
    const message = await inProbe(stub, async ({ git }) => {
      git.refStore.maxRefs = 0;
      try {
        await git.refStore.commit({
          addPacks: [],
          removePacks: [],
          refUpdates: [create("refs/heads/a")],
          expectedVersion: 0,
        });
        return "committed";
      } catch (error) {
        return (error as Error).message;
      }
    });
    expect(message).toMatch(/limit of 0 refs/);
  });
});

describe("SqliteRefStore scoped reads", () => {
  it("reads only the rows in scope", async () => {
    const { stub } = await newProbe();
    const read = await inProbe(stub, ({ git }) => {
      commit(git, [
        create("refs/heads/main"),
        create("refs/tags/v1"),
        ...Array.from({ length: 50 }, (_, i) => create(`refs/pull/${i}/head`)),
      ]);
      const { sql } = git.context.storage;
      const exec = sql.exec.bind(sql);
      const rowsRead = (scope: Parameters<typeof git.refStore.readRefsSync>[0]) => {
        const cursors: { rowsRead: number }[] = [];
        sql.exec = ((query: string, ...bindings: unknown[]) => {
          const cursor = exec(query, ...bindings);
          if (/FROM refs\b/.test(query)) cursors.push(cursor);
          return cursor;
        }) as typeof sql.exec;
        try {
          const refs = git.refStore.readRefsSync(scope).refs.size;
          return { refs, rows: cursors.reduce((n, c) => n + c.rowsRead, 0) };
        } finally {
          sql.exec = exec;
        }
      };
      return {
        all: rowsRead({}),
        heads: rowsRead({ include: ["refs/heads/"] }),
        unhidden: rowsRead({ exclude: ["refs/pull/"] }),
      };
    });
    expect(read.all).toMatchObject({ refs: 52 });
    expect(read.all.rows).toBeGreaterThanOrEqual(52);
    expect(read.heads.refs).toBe(1);
    expect(read.heads.rows).toBeLessThan(10);
    expect(read.unhidden.refs).toBe(2);
    expect(read.unhidden.rows).toBeLessThan(10);
  });

  // Names around the edges of a prefix's range: the next byte after "/" is "0", code points
  // on both sides of the surrogate gap, and the last code point.
  const NAMES = [
    "refs/heads/a",
    "refs/heads/a-b",
    "refs/heads/ab",
    "refs/heads0",
    "refs/headsx",
    "refs/pull/1/head",
    "refs/pull/10/head",
    "refs/pull0",
    "refs/pul",
    "refs/tags/v1",
    "refs/x\u{D7FF}",
    "refs/x\u{D7FF}y",
    "refs/x\u{E000}",
    "refs/x\u{FFFD}",
    "refs/x\u{1F600}",
    "refs/x\u{10FFFF}",
    "refs/x\u{10FFFF}a",
    "refs/y",
  ];
  const PREFIXES = [
    "",
    "r",
    "refs/",
    "refs/heads",
    "refs/heads/",
    "refs/heads/a",
    "refs/pull/",
    "refs/pull/1",
    "refs/x\u{D7FF}",
    "refs/x\u{FFFD}",
    "refs/x\u{1F600}",
    "refs/x\u{10FFFF}",
    "refs/x",
    "HEAD",
    "refs/zzz",
  ];
  const starts = (name: string, prefixes: readonly string[]) =>
    prefixes.some((p) => name.startsWith(p));

  it("reads exactly the refs a set of included and excluded prefixes select", async () => {
    const { stub } = await newProbe();
    const mismatches = await inProbe(stub, ({ git }) => {
      const stored = commit(
        git,
        NAMES.map((name, i) => create(name, i + 1)),
      );
      if (!stored.ok) return [`not stored: ${JSON.stringify(stored)}`];
      git.refStore.setHead("refs/heads/a");
      const all = git.refStore.readRefsSync();
      const out: string[] = [];
      const check = (include: string[] | undefined, exclude: string[] | undefined) => {
        const scoped = git.refStore.readRefsSync({
          ...(include && { include }),
          ...(exclude && { exclude }),
        });
        const expected = NAMES.filter(
          (n) => (!include || starts(n, include)) && !(exclude && starts(n, exclude)),
        ).sort();
        const got = [...scoped.refs.keys()].sort();
        if (JSON.stringify(got) !== JSON.stringify(expected))
          out.push(`${JSON.stringify({ include, exclude })}: ${JSON.stringify(got)}`);
        if (scoped.version !== all.version || scoped.head !== all.head)
          out.push(`${JSON.stringify({ include, exclude })}: version or head differs`);
      };
      for (const p of PREFIXES) {
        check([p], undefined);
        check(undefined, [p]);
        for (const q of PREFIXES) {
          check([p, q], undefined);
          check([p], [q]);
        }
      }
      check([], undefined);
      return out;
    });
    expect(mismatches).toEqual([]);
  });
});
