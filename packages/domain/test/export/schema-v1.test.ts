import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MAX_LINE_BYTES, utf8Length } from "../../src/export/format.js";
import {
  ENTITY_LINE_SCHEMAS,
  type EntityLineKind,
  encodeEntityLine,
  parseEntityLine,
} from "../../src/export/schema-v1.js";
import * as arb from "./arbitraries.js";

const ARBITRARIES: { readonly [K in EntityLineKind]: fc.Arbitrary<unknown> } = {
  principal: arb.principal,
  missingObject: arb.missingObject,
  issue: arb.issue,
  issueTombstone: arb.issueTombstone,
  pull: arb.pull,
  pullHead: arb.pullHead,
  comment: arb.comment,
  review: arb.review,
  reviewThread: arb.reviewThread,
  reviewComment: arb.reviewComment,
  label: arb.label,
  milestone: arb.milestone,
  release: arb.release,
  repoEntry: arb.repoEntry,
};

const KINDS = Object.keys(ARBITRARIES) as EntityLineKind[];

describe("entity lines", () => {
  it("covers every kind the format defines", () => {
    expect(new Set(KINDS)).toEqual(new Set(Object.keys(ENTITY_LINE_SCHEMAS)));
  });

  for (const kind of KINDS)
    it(`round-trips a ${kind} field for field`, () => {
      fc.assert(
        fc.property(ARBITRARIES[kind], (value) => {
          const line = encodeEntityLine(kind, value);
          expect(line).not.toContain("\n");
          expect(parseEntityLine(kind, line)).toEqual({ ok: true, value });
        }),
        { numRuns: 60 },
      );
    });

  it("refuses unknown fields: a newer producer's data is never dropped silently", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...KINDS).chain((k) => ARBITRARIES[k].map((v) => [k, v] as const)),
        ([kind, value]) => {
          const line = JSON.stringify({ ...(value as object), addedLater: 1 });
          expect(parseEntityLine(kind, line)).toMatchObject({
            ok: false,
            error: { code: "invalid" },
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("refuses an object carrying an excluded stored column", () => {
    const pull = fc.sample(arb.pull, 1)[0] as Record<string, unknown>;
    for (const column of ["lastPusherGrant", "generation", "version", "conversationId"])
      expect(parseEntityLine("pull", JSON.stringify({ ...pull, [column]: "x" }))).toMatchObject({
        ok: false,
      });
    const release = fc.sample(
      arb.release.filter((r) => r.assets.length > 0),
      1,
    )[0] as {
      assets: Record<string, unknown>[];
    };
    const withObjectId = {
      ...release,
      assets: [{ ...release.assets[0], objectId: "o" }, ...release.assets.slice(1)],
    };
    expect(parseEntityLine("release", JSON.stringify(withObjectId))).toMatchObject({ ok: false });
  });

  it("refuses token, key and grant ids, and repository ids, in principal fields", () => {
    const comment = fc.sample(arb.comment, 1)[0] as Record<string, unknown>;
    for (const prefix of ["tok", "key", "grt", "rep", "ses"])
      expect(
        parseEntityLine(
          "comment",
          JSON.stringify({ ...comment, authorId: `${prefix}_${"0".repeat(26)}` }),
        ),
      ).toMatchObject({ ok: false, error: { code: "invalid" } });
  });

  it("refuses a line over the byte cap before parsing it", () => {
    const line = `"${"x".repeat(MAX_LINE_BYTES)}"`;
    const parse = JSON.parse;
    let parsed = false;
    JSON.parse = ((...args: Parameters<typeof parse>) => {
      parsed = true;
      return parse(...args);
    }) as typeof JSON.parse;
    try {
      expect(parseEntityLine("comment", line)).toMatchObject({
        ok: false,
        error: { code: "too_large" },
      });
    } finally {
      JSON.parse = parse;
    }
    expect(parsed).toBe(false);
  });

  it("refuses text that is not JSON", () => {
    expect(parseEntityLine("label", "{")).toMatchObject({ ok: false, error: { code: "invalid" } });
  });

  it("enforces the stored tables' constraints, and only those", () => {
    const issue = fc.sample(
      arb.issue.filter((i) => i.state === "open"),
      1,
    )[0] as Record<string, unknown>;
    expect(parseEntityLine("issue", JSON.stringify({ ...issue, closedAt: 5 }))).toMatchObject({
      ok: false,
    });
    const release = fc.sample(
      arb.release.filter((r) => r.draft),
      1,
    )[0] as Record<string, unknown>;
    expect(
      parseEntityLine("release", JSON.stringify({ ...release, tagOid: "a".repeat(40) })),
    ).toMatchObject({
      ok: false,
    });
    // An upper-case colour is stored as given (the table checks only its length).
    const label = fc.sample(arb.label, 1)[0] as Record<string, unknown>;
    expect(parseEntityLine("label", JSON.stringify({ ...label, color: "ABCDEF" }))).toMatchObject({
      ok: true,
    });
    // A subject holds each label and assignee once (the tables' primary keys).
    const withLabels = { ...issue, labels: [3, 3] };
    expect(parseEntityLine("issue", JSON.stringify(withLabels))).toMatchObject({ ok: false });
  });
});

/** A string of `n` code units that JSON escapes to six bytes each. */
const worst = (n: number) => "\u0001".repeat(n);
const ULID = "0".repeat(26);
const ext = `ext_fyrden_usr_${ULID}`;
const SHA = "a".repeat(40);
const BIG = Number.MAX_SAFE_INTEGER;

describe("the line cap", () => {
  it("holds the largest entity of every kind, fully escaped", () => {
    const actor = ext;
    const chain = Array.from({ length: 16 }, () => actor);
    const assignees = Array.from({ length: 100 }, (_, i) => ({
      principal: `ext_github_${10n ** 19n + BigInt(i)}`,
      root: actor,
      assignedAt: BIG,
    }));
    const labels = Array.from({ length: 1000 }, (_, i) => BIG - i);
    const largest: { readonly [K in EntityLineKind]?: unknown } = {
      issue: {
        number: BIG,
        title: worst(1024),
        body: worst(65_536),
        state: "closed",
        stateReason: "duplicate",
        duplicateOf: BIG,
        locked: true,
        lockReason: "too heated",
        authorId: actor,
        authorRoot: actor,
        authorActChain: chain,
        closedAt: BIG,
        closedBy: actor,
        createdAt: BIG,
        updatedAt: BIG,
        milestone: BIG,
        labels,
        assignees,
      },
      pull: {
        number: BIG,
        title: worst(1024),
        body: worst(65_536),
        state: "merged",
        draft: true,
        authorId: actor,
        authorRoot: actor,
        authorActChain: chain,
        baseRef: worst(1024),
        baseSha: SHA,
        headRef: worst(1024),
        headSha: SHA,
        head: { kind: "fork", sourceRepoId: `rep_${ULID}` },
        headRefDeleted: true,
        maintainerCanModify: true,
        locked: true,
        lockReason: "too heated",
        closedAt: BIG,
        mergeCommitSha: SHA,
        mergedBy: actor,
        mergedAt: BIG,
        lastPusher: actor,
        lastPushAt: BIG,
        approvalsAfterReview: BIG,
        createdAt: BIG,
        updatedAt: BIG,
        milestone: BIG,
        labels,
        assignees,
      },
      review: {
        id: BIG,
        number: BIG,
        reviewerId: actor,
        reviewerRoot: actor,
        byAgent: true,
        actChain: chain,
        state: "CHANGES_REQUESTED",
        commitSha: SHA,
        body: worst(65_536),
        submittedAt: BIG,
        dismissedAt: BIG,
        dismissedBy: actor,
        dismissalMessage: worst(4096),
      },
      reviewThread: {
        id: BIG,
        number: BIG,
        commitSha: SHA,
        mergeBaseSha: SHA,
        path: worst(4096),
        side: "RIGHT",
        line: BIG,
        startLine: BIG,
        resolvedAt: BIG,
        resolvedBy: actor,
      },
      release: {
        id: BIG,
        tagName: worst(1024),
        name: worst(1024),
        body: worst(65_536),
        draft: false,
        prerelease: true,
        author: actor,
        tagOid: SHA,
        commitOid: SHA,
        publishedAt: BIG,
        createdAt: BIG,
        updatedAt: BIG,
        assets: Array.from({ length: 100 }, () => ({
          id: BIG,
          name: worst(255),
          contentType: worst(255),
          bytes: 2 ** 43,
          sha256: "b".repeat(64),
          uploader: actor,
          createdAt: BIG,
          updatedAt: BIG,
        })),
      },
    };
    for (const [kind, value] of Object.entries(largest)) {
      const line = encodeEntityLine(kind as EntityLineKind, value);
      expect(utf8Length(line) + 1, kind).toBeLessThanOrEqual(MAX_LINE_BYTES);
    }
  });
});

const EXCLUDED_NAME =
  /secret|token|password|passphrase|email|member|grant|session|credential|cookie|private|signature|^key$|Key$|objectId|uploadId|multipart/i;

describe("the schemas themselves", () => {
  const walk = (
    schema: unknown,
    at: string,
    visit: (node: Record<string, unknown>, at: string) => void,
  ): void => {
    if (schema === null || typeof schema !== "object") return;
    const node = schema as Record<string, unknown>;
    visit(node, at);
    for (const [k, v] of Object.entries(node)) {
      if (Array.isArray(v))
        for (const [i, item] of v.entries()) walk(item, `${at}.${k}[${i}]`, visit);
      else if (v && typeof v === "object") walk(v, `${at}.${k}`, visit);
    }
  };

  for (const [kind, schema] of Object.entries(ENTITY_LINE_SCHEMAS))
    it(`${kind}: no secret, member, token or key field, and every string and array bounded`, () => {
      const json = z.toJSONSchema(schema as z.ZodType, { unrepresentable: "any", io: "input" });
      walk(json, kind, (node, at) => {
        const properties = node.properties as Record<string, unknown> | undefined;
        for (const name of Object.keys(properties ?? {}))
          expect(name, `${at}.${name}`).not.toMatch(EXCLUDED_NAME);
        if (node.type === "string" && node.const === undefined && node.enum === undefined)
          expect(node.maxLength ?? (node.pattern ? "pattern" : undefined), at).toBeDefined();
        if (node.type === "array") expect(node.maxItems, at).toBeDefined();
      });
    });
});
