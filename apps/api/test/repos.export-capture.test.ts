import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  EXPORT_ENTITY_FILES,
  EXPORT_FILE_LINE_KIND,
  EXPORT_VALIDATION_ORDER,
  type ExportEntityFile,
  type ExportLine,
  type ExportRelease,
  type ExportRepoEntry,
  encodeExportLine,
  exportPaths,
  parseExportLine,
  RepoArchiveValidator,
} from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import {
  CAPTURE_PAGE,
  type CapturedEntity,
  type CapturedRelease,
  type CapturedRepo,
  type CaptureKey,
  type CapturePage,
  type CapturePageRequest,
  type CapturePosition,
  type CaptureSources,
  readCapturePage,
} from "../src/do/repo/export-capture.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { scopedToken } from "./helpers/principals.js";
import { type PushTarget, postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { bytesOf, draft, upload } from "./helpers/release-assets.js";
import type { ReleaseRepo } from "./helpers/releases.js";
import { inRepo } from "./helpers/repo-git.js";
import { countSql } from "./helpers/sql-stats.js";

const fx = inject("pushFixtures");
const FILES = Object.keys(EXPORT_ENTITY_FILES) as ExportEntityFile[];

type Line<F extends ExportEntityFile> = ExportLine<(typeof EXPORT_FILE_LINE_KIND)[F]>;

type Seeded = {
  owner: Who;
  reviewer: Who;
  agent: string;
  id: string;
  forkId: string;
  stub: DurableObjectStub<RepoDO>;
  issue: number;
  agentIssue: number;
  deletedIssue: number;
  deletedLabel: number;
  pull: number;
  merged: number;
  mergeSha: string;
  forked: number;
  dismissed: number;
  dismissal: string;
  latestReview: number;
  resolvedThread: number;
  draftRelease: number;
  asset: Uint8Array;
  removed: {
    comment: number;
    label: number;
    milestone: number;
    thread: number;
    reviewComment: number;
    release: number;
    asset: number;
  };
};

const capture = async (stub: DurableObjectStub<RepoDO>, request: CapturePageRequest) =>
  (await stub.capturePage(request)) as CapturePage | "stale" | "gone";

async function call<T = { number?: number; id?: number }>(
  who: Who,
  method: string,
  route: string,
  body?: unknown,
): Promise<T> {
  const res = await json<T>(api(method, route, who.token, body));
  expect(res.status, `${method} ${route}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body;
}

async function seed(): Promise<Seeded> {
  const owner = await user();
  const reviewer = await user();
  const contributor = await user();
  const repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  const stub = env.REPO.getByName(repo.id);
  const path = `/repos/${owner.handle}/${repo.name}`;
  const as = <T = { number?: number; id?: number }>(
    who: Who,
    method: string,
    route: string,
    body?: unknown,
  ) => call<T>(who, method, `${path}${route}`, body);
  const made = async (method: string, route: string, body?: unknown) => {
    const out = await as(owner, method, route, body);
    return out.number ?? out.id ?? 0;
  };
  const target: PushTarget = {
    repo: { id: repo.id, name: repo.name, stub },
    owner: {
      principalId: owner.principalId,
      token: await scopedToken(owner.principalId, [], "git"),
    },
    path: `/${owner.handle}/${repo.name}.git`,
  };
  const push = async (refs: { old: string; new: string; ref: string }[], pack: string) => {
    const pushed = await postPush(target, pushBody(refs, { pack }));
    expect(pushed.status).toBe(200);
    for (const { ref } of refs) expect(pushed.report).toContain(`ok ${ref}\n`);
  };
  await push(
    [
      { old: ZERO, new: fx.c1, ref: "refs/heads/main" },
      { old: ZERO, new: fx.c2, ref: "refs/heads/feature" },
    ],
    fx.packC2,
  );
  await push([{ old: ZERO, new: fx.tag, ref: "refs/tags/v1" }], fx.packTagOnC2);
  await push([{ old: ZERO, new: fx.c4, ref: "refs/heads/side" }], fx.packC4OnC1);
  await push([{ old: ZERO, new: fx.c1, ref: "refs/heads/other" }], fx.packEmpty);
  await made("PUT", `/collaborators/${reviewer.handle}`, { permission: "push" });
  await made("PUT", `/collaborators/${contributor.handle}`, { permission: "pull" });

  const issue = await made("POST", "/issues", { title: "One", body: "First" });
  const deletedIssue = await made("POST", "/issues", { title: "Doomed" });
  const milestone = await made("POST", "/milestones", { title: uniqueId("m") });
  await made("POST", `/issues/${issue}/labels`, { labels: ["bug", "enhancement"] });
  await made("POST", `/issues/${issue}/assignees`, { assignees: [owner.handle] });
  await made("PATCH", `/issues/${issue}`, { milestone });
  await made("POST", `/issues/${issue}/comments`, { body: "A comment." });
  await made("POST", `/issues/${deletedIssue}/comments`, { body: "Gone with it." });
  const deletedLabel = (await as<{ id: number }>(owner, "GET", "/labels/enhancement")).id;
  await made("DELETE", "/labels/enhancement");
  await made("DELETE", `/issues/${deletedIssue}`);
  const agent = await agentFor(owner, ["issues:write"]);
  const agentIssue = (
    await call<{ number: number }>({ ...owner, token: agent.delegated }, "POST", `${path}/issues`, {
      title: "Opened by an agent",
    })
  ).number;

  const pull = await made("POST", "/pulls", { title: "Two", head: "feature", base: "main" });
  await push([{ old: fx.c2, new: fx.c3, ref: "refs/heads/feature" }], fx.packC3ThinOnC2);
  await made("POST", `/issues/${pull}/comments`, { body: "On the pull request." });
  const review = (event: string) =>
    as<{ id: number }>(reviewer, "POST", `/pulls/${pull}/reviews`, {
      commit_id: fx.c3,
      event,
      body: event,
    });
  const dismissed = (await review("APPROVE")).id;
  const dismissal = "Out of date";
  await made("PUT", `/pulls/${pull}/reviews/${dismissed}/dismissals`, { message: dismissal });
  const latestReview = (await review("COMMENT")).id;
  const threadComment = (line: number, commit: string, anchor: Record<string, unknown> = {}) =>
    as<{ id: number; thread_id: number }>(reviewer, "POST", `/pulls/${pull}/comments`, {
      commit_id: commit,
      path: "a.txt",
      line,
      body: "Look here.",
      ...anchor,
    });
  const first = await threadComment(2, fx.c2, { side: "LEFT", start_line: 1 });
  await made("POST", `/pulls/${pull}/comments`, { in_reply_to: first.id, body: "Seen." });
  const resolvedThread = (await threadComment(2, fx.c3)).thread_id;
  await made("PUT", `/pulls/${pull}/threads/${resolvedThread}/resolution`);
  await made("PATCH", `/pulls/${pull}`, { base: "other" });

  const merged = await made("POST", "/pulls", { title: "Side", head: "side", base: "main" });
  const mergeSha = (await as<{ sha: string }>(owner, "PUT", `/pulls/${merged}/merge`)).sha;

  const fork = await call<{ id: string; name: string }>(contributor, "POST", `${path}/forks`, {
    name: uniqueId("fork"),
  });
  const forked = (
    await as<{ number: number }>(contributor, "POST", "/pulls", {
      title: "From a fork",
      head: `${contributor.handle}:feature`,
      base: "main",
    })
  ).number;

  const r: ReleaseRepo = { owner, id: repo.id, name: repo.name, path, stub };
  const release = await draft(r, "v1");
  const asset = bytesOf(1000, 7);
  const uploaded = await upload(r, release, "build.bin", asset);
  expect(uploaded.status, JSON.stringify(uploaded.body)).toBeLessThan(300);
  await made("PATCH", `/releases/${release}`, { draft: false });
  const draftRelease = await draft(r, "v-draft");

  // The highest id of each kind, given out and then deleted: the sequences must stay past it.
  const removedLabel = uniqueId("l");
  const removed = {
    comment: await made("POST", `/issues/${issue}/comments`, { body: "Short-lived." }),
    label: await made("POST", "/labels", { name: removedLabel, color: "ededed" }),
    milestone: await made("POST", "/milestones", { title: uniqueId("m") }),
    ...(await threadComment(3, fx.c3).then((c) => ({ reviewComment: c.id, thread: c.thread_id }))),
    release: await draft(r, "v-gone"),
    asset: ((await upload(r, release, "gone.bin", bytesOf(10, 3))).body.asset?.id ?? 0) as number,
  };
  await made("DELETE", `/issues/comments/${removed.comment}`);
  await made("DELETE", `/labels/${removedLabel}`);
  await made("DELETE", `/milestones/${removed.milestone}`);
  await made("DELETE", `/pulls/comments/${removed.reviewComment}`);
  await made("DELETE", `/releases/${removed.release}`);
  await made("DELETE", `/releases/assets/${removed.asset}`);

  return {
    owner,
    reviewer,
    agent: agent.id,
    id: repo.id,
    forkId: fork.id,
    stub,
    issue,
    agentIssue,
    deletedIssue,
    deletedLabel,
    pull,
    merged,
    mergeSha,
    forked,
    dismissed,
    dismissal,
    latestReview,
    resolvedThread,
    draftRelease,
    asset,
    removed,
  };
}

async function walk(
  stub: DurableObjectStub<RepoDO>,
  kind: ExportEntityFile,
  limit: number,
): Promise<CapturePage[]> {
  const first = await capture(stub, { kind: "repo", after: null, limit: 1 });
  if (first === "stale" || first === "gone") throw new Error(`no page: ${first}`);
  const expected = { epochGen: first.epochGen, ownerGen: first.ownerGen };
  const pages: CapturePage[] = [];
  let after: CaptureKey | null = null;
  for (let n = 0; n < MAX_WALK_PAGES; n++) {
    const page = await capture(stub, { kind, after, limit, expected });
    if (page === "stale" || page === "gone") throw new Error(`no page: ${page}`);
    pages.push(page);
    if (page.next === null) return pages;
    if (after !== null && !keyAfter(page.next, after))
      throw new Error(`${kind} cursor did not advance past ${JSON.stringify(after)}`);
    after = page.next;
  }
  throw new Error(`${kind} took more than ${MAX_WALK_PAGES} pages`);
}

const MAX_WALK_PAGES = 200;

function keyAfter(next: CaptureKey, after: CaptureKey): boolean {
  if (typeof next === "number" && typeof after === "number") return next > after;
  if (typeof next === "object" && typeof after === "object")
    return next.number > after.number || (next.number === after.number && next.sha > after.sha);
  return false;
}

const all = async (stub: DurableObjectStub<RepoDO>, kind: ExportEntityFile) =>
  (await walk(stub, kind, CAPTURE_PAGE.entities)).flatMap((p) => p.entities);

async function captureAll(stub: DurableObjectStub<RepoDO>) {
  const page = await capture(stub, { kind: "repo", after: null, limit: 1 });
  if (page === "stale" || page === "gone") throw new Error(`no page: ${page}`);
  const repo = page.entities[0] as CapturedRepo;
  const files = {} as {
    [F in ExportEntityFile]: F extends "releases" ? CapturedRelease[] : Line<F>[];
  };
  for (const file of FILES) (files as Record<string, unknown>)[file] = await all(stub, file);
  return { repo, files };
}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (data: string | Uint8Array) =>
  hex(
    await crypto.subtle.digest(
      "SHA-256",
      typeof data === "string" ? new TextEncoder().encode(data) : data,
    ),
  );
const utf8 = (text: string) => new TextEncoder().encode(text).length;

async function descriptor(path: string, lines: readonly string[]) {
  const text = lines.map((line) => `${line}\n`).join("");
  return { path, count: lines.length, bytes: utf8(text), sha256: await sha256(text) };
}

/** Keeps every captured property, so a stray one fails strict parsing; the digest stands in for the assembly's. */
const withDigests = (release: CapturedRelease, digest: string): ExportRelease => ({
  ...release,
  assets: release.assets.map((a) => ({ ...a, sha256: digest })),
});

function* leaves(value: unknown): Generator<unknown> {
  if (Array.isArray(value)) for (const v of value) yield* leaves(v);
  else if (value !== null && typeof value === "object")
    for (const v of Object.values(value)) yield* leaves(v);
  else yield value;
}

const byNumber = <T extends { number: number }>(lines: T[], number: number) =>
  lines.find((l) => l.number === number);

describe("an export's capture", () => {
  it("captures every kind as the archive's lines, which validate as one repository", async () => {
    const s = await seed();
    const { repo, files } = await captureAll(s.stub);

    expect(repo.sourceRepoId).toBe(s.id);
    expect(repo.repo.defaultBranch).toBe("refs/heads/main");
    expect(repo.consistency.sourceSeq).toBeGreaterThan(0);
    expect(repo.consistency.refsVersion).toBeGreaterThan(0);
    expect(repo.sequences).toEqual({
      number: s.forked + 1,
      label: s.removed.label + 1,
      milestone: s.removed.milestone + 1,
      comment: s.removed.comment + 1,
      review: s.latestReview + 1,
      thread: s.removed.thread + 1,
      reviewComment: s.removed.reviewComment + 1,
      release: s.removed.release + 1,
      asset: s.removed.asset + 1,
    });
    expect(files.labels.map((l) => l.id)).not.toContain(s.removed.label);
    expect(files.milestones.map((m) => m.number)).not.toContain(s.removed.milestone);
    expect(files.comments.map((c) => c.id)).not.toContain(s.removed.comment);
    expect(files.reviewThreads.map((t) => t.id)).not.toContain(s.removed.thread);
    expect(files.reviewComments.map((c) => c.id)).not.toContain(s.removed.reviewComment);
    expect(files.releases.map((r) => r.id)).not.toContain(s.removed.release);
    expect(files.releases.flatMap((r) => r.assets.map((a) => a.id))).not.toContain(s.removed.asset);

    const digest = await sha256(s.asset);
    const lines = {} as Record<ExportEntityFile, string[]>;
    for (const file of FILES) {
      const kind = EXPORT_FILE_LINE_KIND[file];
      lines[file] = (files[file] as CapturedEntity[]).map((captured) => {
        const entity =
          file === "releases" ? withDigests(captured as CapturedRelease, digest) : captured;
        const parsed = parseExportLine(kind, JSON.stringify(entity));
        expect(parsed, `${file}: ${JSON.stringify(entity)}`).toMatchObject({ ok: true });
        const line = encodeExportLine(kind, entity);
        if (file !== "releases") expect(line).toBe(JSON.stringify(entity));
        return line;
      });
    }
    for (const release of files.releases)
      for (const a of release.assets)
        expect(Object.keys(a)).toEqual([
          "id",
          "name",
          "contentType",
          "bytes",
          "uploader",
          "createdAt",
          "updatedAt",
        ]);

    expect(files.issues.map((i) => i.number)).toEqual([s.issue, s.agentIssue]);
    expect(files.issueTombstones).toEqual([
      { number: s.deletedIssue, deletedAt: expect.any(Number), deletedBy: s.owner.principalId },
    ]);
    // A label deleted while attached stays as its id.
    expect(byNumber(files.issues, s.issue)).toMatchObject({
      title: "One",
      body: "First",
      labels: expect.arrayContaining([s.deletedLabel]),
      milestone: 1,
      assignees: [
        {
          principal: s.owner.principalId,
          root: s.owner.principalId,
          assignedAt: expect.any(Number),
        },
      ],
      authorActChain: [],
    });
    expect(byNumber(files.issues, s.agentIssue)).toMatchObject({
      authorId: s.owner.principalId,
      authorRoot: s.owner.principalId,
      authorActChain: [s.agent],
    });

    expect(byNumber(files.pulls, s.pull)).toMatchObject({
      state: "open",
      baseRef: "other",
      baseSha: fx.c1,
      headRef: "feature",
      headSha: fx.c3,
      head: { kind: "same" },
      lastPusher: s.owner.principalId,
      lastPushAt: expect.any(Number),
      approvalsAfterReview: s.latestReview,
      mergeCommitSha: null,
    });
    const merged = byNumber(files.pulls, s.merged);
    expect(merged).toMatchObject({
      state: "merged",
      baseRef: "main",
      baseSha: fx.c1,
      headSha: fx.c4,
      mergeCommitSha: s.mergeSha,
      mergedBy: s.owner.principalId,
      mergedAt: expect.any(Number),
      approvalsAfterReview: null,
    });
    expect(merged?.closedAt).toBe(merged?.mergedAt);
    expect(byNumber(files.pulls, s.forked)).toMatchObject({
      state: "open",
      headRef: "feature",
      headSha: fx.c3,
      head: { kind: "fork", sourceRepoId: s.forkId },
    });
    expect(files.pullHeads.filter((h) => h.number === s.pull)).toEqual(
      [fx.c2, fx.c3].sort().map((sha) => ({ number: s.pull, sha })),
    );

    expect(files.comments.map((c) => c.number)).toEqual([s.issue, s.pull]);
    expect(files.reviews).toEqual([
      expect.objectContaining({
        id: s.dismissed,
        number: s.pull,
        reviewerId: s.reviewer.principalId,
        state: "APPROVED",
        dismissedAt: expect.any(Number),
        dismissedBy: s.owner.principalId,
        dismissalMessage: s.dismissal,
      }),
      expect.objectContaining({
        id: s.latestReview,
        state: "COMMENTED",
        dismissedAt: null,
        dismissedBy: null,
        dismissalMessage: null,
      }),
    ]);
    expect(files.reviewThreads).toEqual([
      expect.objectContaining({
        commitSha: fx.c2,
        mergeBaseSha: fx.c1,
        path: "a.txt",
        side: "LEFT",
        startLine: 1,
        line: 2,
        resolvedAt: null,
        resolvedBy: null,
      }),
      expect.objectContaining({
        id: s.resolvedThread,
        commitSha: fx.c3,
        mergeBaseSha: null,
        side: "RIGHT",
        startLine: null,
        line: 2,
        resolvedAt: expect.any(Number),
        resolvedBy: s.owner.principalId,
      }),
    ]);
    const [opening] = files.reviewComments;
    expect(files.reviewComments.map((c) => c.inReplyTo)).toEqual([null, opening?.id, null]);

    expect(files.releases).toEqual([
      expect.objectContaining({
        tagName: "v1",
        draft: false,
        tagOid: fx.tag,
        commitOid: fx.c2,
        publishedAt: expect.any(Number),
      }),
      expect.objectContaining({
        id: s.draftRelease,
        tagName: "v-draft",
        draft: true,
        tagOid: null,
        commitOid: null,
        publishedAt: null,
        assets: [],
      }),
    ]);

    const id = s.id;
    const entry: ExportRepoEntry = {
      ...repo,
      git: {
        state: "bundle",
        bundle: { path: exportPaths.bundle(id), bytes: 0, sha256: "0".repeat(64) },
        head: "branch",
        refs: 5,
        syntheticPrefix: "refs/fyrden-export/",
        syntheticRefs: 0,
        missingObjects: await descriptor(exportPaths.missingObjects(id), []),
      },
      files: Object.fromEntries(
        await Promise.all(
          FILES.map(async (f) => [f, await descriptor(exportPaths.entities(id, f), lines[f])]),
        ),
      ) as ExportRepoEntry["files"],
      assets: { count: 1, bytes: s.asset.length },
      measures: {
        packBytes: 0,
        declaredObjects: 0,
        headerEntries: 0,
        headerBytes: 0,
        validationKeys: 0,
        estimatedRowsWritten: 0,
      },
      eligibility: [],
    };
    expect(parseExportLine("repoEntry", JSON.stringify(entry))).toMatchObject({ ok: true });
    const principals = new Set([s.owner.principalId, s.reviewer.principalId, s.agent]);
    for (const p of files.pulls) principals.add(p.authorId);
    const validator = new RepoArchiveValidator(entry, { hasPrincipal: (p) => principals.has(p) });
    for (const file of EXPORT_VALIDATION_ORDER)
      if (file !== "missingObjects") for (const line of lines[file]) validator.add(file, line);
    const present = new Set([
      ...files.pulls.flatMap((p) => [p.baseSha, p.headSha]),
      ...files.releases.flatMap((r) =>
        r.draft ? [] : [r.tagOid as string, r.commitOid as string],
      ),
    ]);
    const named = new Set([
      ...files.pullHeads.map((h) => h.sha),
      ...files.pulls.flatMap((p) => (p.mergeCommitSha ? [p.mergeCommitSha] : [])),
      ...files.reviews.map((r) => r.commitSha),
      ...files.reviewThreads.flatMap((t) => [
        t.commitSha,
        ...(t.mergeBaseSha ? [t.mergeBaseSha] : []),
      ]),
    ]);
    expect([...present]).toEqual(expect.arrayContaining([fx.c1, fx.c2, fx.c3, fx.c4, fx.tag]));
    expect([...present, ...named]).toContain(s.mergeSha);
    const currentHeads = new Set(files.pulls.map((p) => p.headSha));
    expect(validator.finish()).toEqual({
      ok: true,
      value: {
        mustHave: [...new Set([...present, ...currentHeads])].sort(),
        historical: [...named].filter((oid) => !present.has(oid) && !currentHeads.has(oid)).sort(),
        missing: [],
        currentHeads: [...currentHeads].sort(),
      },
    });
  });

  it("leaves each asset's sha256 to the assembly: storage keeps no digest of the object", async () => {
    const s = await seed();
    const [release] = (await all(s.stub, "releases")) as CapturedRelease[];
    expect(release?.assets).toHaveLength(1);
    expect(release?.assets[0]).not.toHaveProperty("sha256");
    expect(parseExportLine("release", JSON.stringify(release))).toMatchObject({ ok: false });
  });

  it("goes a page at a time in key order, the same entities whatever the page size", async () => {
    const s = await seed();
    for (const file of FILES) {
      const whole = await walk(s.stub, file, CAPTURE_PAGE.entities);
      expect(whole, file).toHaveLength(1);
      const single = await walk(s.stub, file, 1);
      const entities = single.flatMap((p) => p.entities);
      expect(entities, file).toEqual(whole[0]?.entities);
      expect(single.map((p) => p.entities.length)).toEqual([...entities.map(() => 1), 0]);
      expect(new Set(entities.map((e) => JSON.stringify(e))).size).toBe(entities.length);
    }
    const heads = await walk(s.stub, "pullHeads", 1);
    const keys = (await all(s.stub, "pullHeads")) as Line<"pullHeads">[];
    expect(heads.map((p) => p.next)).toEqual([...keys, null]);
  });

  it("stops a page of stored rows at its bytes, reading one row past what it sends at most", async () => {
    const owner = await user();
    const repo = (
      await json<{ id: string; name: string }>(
        api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
      )
    ).body;
    const stub = env.REPO.getByName(repo.id);
    const number = (
      await call<{ number: number }>(owner, "POST", `/repos/${owner.handle}/${repo.name}/issues`, {
        title: "Long",
      })
    ).number;
    const stored = 24;
    await runInDurableObject(stub, (_: RepoDO, state) => {
      for (let i = 0; i < stored; i++)
        state.storage.sql.exec(
          `INSERT INTO comments (number, author_id, author_root, body, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 1)`,
          number,
          owner.principalId,
          owner.principalId,
          "é".repeat(65_536),
        );
    });
    const { page, read } = await inRepo(stub, async (r) => {
      const counter = countSql(r.git.context.storage.sql, /\bfrom\s+comments\b/i);
      const page = await r.capturePage({ kind: "comments", after: null, limit: 200 });
      return { page, read: counter.stop().read };
    });
    if (page === "stale" || page === "gone") throw new Error(`no page: ${page}`);
    const sent = page.entities as Line<"comments">[];
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.length).toBeLessThan(stored);
    expect(new TextEncoder().encode(JSON.stringify(page)).length).toBeLessThanOrEqual(
      CAPTURE_PAGE.bytes,
    );
    // The row that did not fit, and one more: a cursor stepped k times reports k + 1 rows read
    // (measured in local workerd); one buffered whole reports all of them.
    expect(read).toBeGreaterThanOrEqual(sent.length);
    expect(read).toBeLessThanOrEqual(sent.length + 2);
    expect(page.next).toBe(sent.at(-1)?.id);
    const ids = (await walk(stub, "comments", 200)).flatMap((p) =>
      (p.entities as Line<"comments">[]).map((c) => c.id),
    );
    expect(ids).toHaveLength(stored);
    expect(ids.slice(0, sent.length)).toEqual(sent.map((c) => c.id));
  });

  it("answers stale under another epoch or ownership than the export's, and gone without a repository or while deleting", async () => {
    const owner = await user();
    const repo = (
      await json<{ id: string; name: string }>(
        api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
      )
    ).body;
    const stub = env.REPO.getByName(repo.id);
    const first = await capture(stub, { kind: "repo", after: null, limit: 1 });
    if (first === "stale" || first === "gone") throw new Error(`no page: ${first}`);
    const { epochGen, ownerGen } = first;
    const labels = (expected: { epochGen: number; ownerGen: number }) =>
      capture(stub, { kind: "labels", after: null, limit: 1, expected });
    expect(await labels({ epochGen, ownerGen })).toMatchObject({ epochGen, ownerGen });
    const bump = (column: "epoch_gen" | "owner_gen", by: number) =>
      runInDurableObject(stub, (_: RepoDO, state) => {
        state.storage.sql.exec(`UPDATE repo_meta SET ${column} = ${column} + ? WHERE id = 1`, by);
      });
    await bump("epoch_gen", 1);
    expect(await labels({ epochGen, ownerGen })).toBe("stale");
    await bump("epoch_gen", -1);
    await bump("owner_gen", 1);
    expect(await labels({ epochGen, ownerGen })).toBe("stale");
    expect(await labels({ epochGen, ownerGen: ownerGen + 1 })).not.toBe("stale");

    expect(
      await capture(env.REPO.getByName(uniqueId("none")), { kind: "repo", after: null, limit: 1 }),
    ).toBe("gone");
    await runInDurableObject(stub, (_: RepoDO, state) => {
      state.storage.sql.exec("UPDATE repo_meta SET deleting_at = 1 WHERE id = 1");
    });
    expect(await capture(stub, { kind: "repo", after: null, limit: 1 })).toBe("gone");
  });

  it("carries none of the columns an export excludes", async () => {
    const s = await seed();
    const strings: string[] = [];
    const numbers: number[] = [];
    const text = (name: string) => {
      const sentinel = `SENTINEL_${name}_${uniqueId("x")}`;
      strings.push(sentinel);
      return sentinel;
    };
    const textList = (name: string) => JSON.stringify([text(name)]);
    const number = () => {
      const sentinel = 913_000_001 + numbers.length;
      numbers.push(sentinel);
      return sentinel;
    };
    // Written once everything is seeded: some of these would refuse or break later writes.
    await runInDurableObject(s.stub, (_: RepoDO, state) => {
      const sql = state.storage.sql;
      const release = sql.exec<{ id: number }>("SELECT min(id) AS id FROM releases").one().id;
      sql.exec(
        `UPDATE repo_meta SET epoch_uuid = ?, name_gen = ?, version = ?, next_reaction_id = ?,
           transfer_id = ?, transfer_to = ? WHERE id = 1`,
        text("epoch_uuid"),
        number(),
        number(),
        number(),
        text("transfer_id"),
        text("transfer_to"),
      );
      sql.exec(
        "UPDATE issues SET version = ?, conversation_id = ?",
        number(),
        text("issue_conversation"),
      );
      sql.exec(
        "UPDATE issue_tombstones SET version = ?, deleted_epoch = ?, deleted_seq = ?",
        number(),
        number(),
        number(),
      );
      sql.exec(
        `UPDATE pull_requests SET last_pusher_grant = ?, generation = ?, version = ?,
           head_ref_version = ?, reviews_revision = ?, conversation_id = ?`,
        text("last_pusher_grant"),
        number(),
        number(),
        number(),
        number(),
        text("pull_conversation"),
      );
      for (const table of [
        "comments",
        "reviews",
        "review_threads",
        "review_comments",
        "labels",
        "milestones",
        "releases",
      ])
        sql.exec(`UPDATE ${table} SET version = ?`, number());
      sql.exec(
        "UPDATE milestones SET open_issues = ?, closed_issues = ?, open_pulls = ?, closed_pulls = ?",
        number(),
        number(),
        number(),
        number(),
      );
      sql.exec(
        "UPDATE release_assets SET object_id = ?, name_fold = ?",
        text("asset_object_id"),
        text("name_fold"),
      );
      sql.exec(
        "INSERT INTO release_asset_retained (object_id, bytes, purge_after) VALUES (?, ?, ?)",
        text("retained_object_id"),
        number(),
        number(),
      );
      sql.exec(
        `UPDATE release_asset_counters SET asset_bytes = ?, usage_seq = ?, told_seq = ?,
           retain_until = ?, early_purge_at = ?`,
        number(),
        number(),
        number(),
        number(),
        number(),
      );
      sql.exec(
        `INSERT INTO release_asset_uploads (upload_id, release_id, name, name_fold, content_type,
           replace_existing, bytes, part_bytes, object_id, multipart_id, principal, token_id,
           grant_id, epoch_gen, completion_token, parts, settle_after, state, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'receiving', ?, ?)`,
        text("upload_id"),
        release,
        text("upload_name"),
        text("upload_name_fold"),
        text("upload_content_type"),
        number(),
        number(),
        text("upload_object_id"),
        text("multipart_id"),
        text("upload_principal"),
        text("token_id"),
        text("grant_id"),
        number(),
        text("completion_token"),
        text("parts"),
        number(),
        number(),
        number(),
      );
      sql.exec(
        `INSERT INTO review_requests (pr_number, reviewer_id, requested_by, requested_at,
           reviewer_root, request_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        s.pull,
        text("requested_reviewer"),
        text("requested_by"),
        number(),
        text("requested_root"),
        number(),
      );
      sql.exec(
        `INSERT INTO reactions (id, target, target_id, content, principal, act_chain, created_at)
         VALUES (?, 'subject', ?, '+1', ?, ?, ?)`,
        number(),
        s.issue,
        text("reaction_principal"),
        textList("reaction_act_chain"),
        number(),
      );
      sql.exec(
        `INSERT INTO webhooks (hook_id, url, events, active, config_version, secrets, api_host,
           disabled_reason, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        number(),
        text("webhook_url"),
        textList("webhook_events"),
        number(),
        text("webhook_secrets"),
        text("webhook_api_host"),
        text("webhook_disabled_reason"),
        number(),
        number(),
      );
      sql.exec(
        `INSERT INTO audit_log (epoch_gen, at, actor_id, on_behalf_of, act_chain, token_id,
           grant_id, action, target_id, result, details, request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        number(),
        number(),
        text("audit_actor"),
        text("audit_on_behalf_of"),
        textList("audit_act_chain"),
        text("audit_token_id"),
        text("audit_grant_id"),
        text("audit_action"),
        text("audit_target"),
        text("audit_result"),
        textList("audit_details"),
        text("audit_request_id"),
      );
      sql.exec(
        `INSERT INTO uploads (upload_id, pack_id, r2_key, multipart_id, principal, grant_id,
           token_id, quota_reservation_id, commands, state, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'expired', ?, ?)`,
        text("git_upload_id"),
        text("git_pack_id"),
        text("git_r2_key"),
        text("git_multipart_id"),
        text("git_principal"),
        text("git_grant_id"),
        text("git_token_id"),
        text("git_quota_reservation"),
        textList("git_commands"),
        number(),
        number(),
      );
    });

    const responses: unknown[] = [await capture(s.stub, { kind: "repo", after: null, limit: 1 })];
    for (const file of FILES)
      for (const limit of [1, CAPTURE_PAGE.entities])
        responses.push(...(await walk(s.stub, file, limit)));
    const serialized = JSON.stringify(responses);
    for (const sentinel of strings) expect(serialized).not.toContain(sentinel);
    for (const value of leaves(responses)) expect(numbers).not.toContain(value);
    expect(serialized).not.toMatch(/"(reviewRequests|requestedReviewers|reactions)"/);
  });
});

describe("a capture page", () => {
  const position: CapturePosition = {
    sourceRepoId: "rep_x",
    epochGen: 1,
    ownerGen: 1,
    sourceSeq: 9,
    refsVersion: 4,
    repo: {} as CapturedRepo,
  };
  const big = (n: number) =>
    ({ number: n, body: "é".repeat(400_000) }) as unknown as CapturedEntity;
  let read: number[] = [];
  const sources = (entities: { key: number; entity: CapturedEntity }[]): CaptureSources => ({
    position: () => position,
    *rows(_kind, after, limit) {
      for (const row of entities
        .filter((e) => e.key > ((after as number | null) ?? 0))
        .slice(0, limit)) {
        read.push(row.key);
        yield row;
      }
    },
  });
  const ask = (from: CaptureSources, request: Record<string, unknown>) =>
    readCapturePage(from, {
      kind: "issues",
      after: null,
      limit: CAPTURE_PAGE.entities,
      ...request,
    } as CapturePageRequest);

  it("stops before its bytes pass the bound, the next page resuming after the last entity sent", () => {
    const rows = [1, 2, 3, 4, 5].map((key) => ({ key, entity: big(key) }));
    read = [];
    const first = ask(sources(rows), {});
    if (first === "stale" || first === "gone") throw new Error("no page");
    expect(first.entities).toHaveLength(2);
    expect(first.next).toBe(2);
    expect(read).toEqual([1, 2, 3]);
    expect(new TextEncoder().encode(JSON.stringify(first)).length).toBeLessThanOrEqual(
      CAPTURE_PAGE.bytes,
    );
    const second = ask(sources(rows), { after: 2 });
    if (second === "stale" || second === "gone") throw new Error("no page");
    expect(second.next).toBe(4);
  });

  it("always holds one entity, however large", () => {
    const huge = { number: 1, body: "x".repeat(3 * 1024 * 1024) } as unknown as CapturedEntity;
    const page = ask(
      sources([
        { key: 1, entity: huge },
        { key: 2, entity: big(2) },
      ]),
      {},
    );
    if (page === "stale" || page === "gone") throw new Error("no page");
    expect(page.entities).toHaveLength(1);
    expect(page.next).toBe(1);
  });

  it("names a key after a page its limit fills exactly, then ends with an empty page", () => {
    const rows = [1, 2].map((key) => ({
      key,
      entity: { number: key } as unknown as CapturedEntity,
    }));
    expect(ask(sources(rows), { limit: 2 })).toMatchObject({ next: 2 });
    expect(ask(sources(rows), { limit: 2, after: 2 })).toMatchObject({ entities: [], next: null });
  });

  it("is asked for within bounds, with a key of its kind", () => {
    const from = sources([]);
    expect(() => ask(from, { limit: 0 })).toThrow(/limit/);
    expect(() => ask(from, { limit: CAPTURE_PAGE.entities + 1 })).toThrow(/limit/);
    expect(() => ask(from, { after: -1 })).toThrow(/after/);
    expect(() => ask(from, { after: { number: 1, sha: fx.c1 } })).toThrow(/after/);
    expect(() => ask(from, { kind: "pullHeads", after: 1 })).toThrow(/after/);
    expect(() => ask(from, { kind: "pullHeads", after: { number: 1, sha: "x" } })).toThrow(/after/);
    expect(() => ask(from, { kind: "repo", after: 1 })).toThrow(/after/);
    expect(() => ask(from, { kind: "subjects" })).toThrow(/kind/);
    expect(ask(from, { kind: "pullHeads", after: { number: 1, sha: fx.c1 } })).toMatchObject({
      entities: [],
      next: null,
    });
  });

  it("answers gone without a repository, and stale under another generation", () => {
    expect(
      readCapturePage(
        { position: () => null, rows: () => [] },
        { kind: "repo", after: null, limit: 1 },
      ),
    ).toBe("gone");
    expect(ask(sources([]), { expected: { epochGen: 2, ownerGen: 1 } })).toBe("stale");
  });
});
