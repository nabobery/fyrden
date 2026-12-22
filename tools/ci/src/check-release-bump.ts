// `fyrden upgrade` resumes when the checkout names the release already deployed, so a
// compatibility change that keeps release N's number would install as a resume of N.
import { execFileSync } from "node:child_process";

export const RELEASE_FILE = "packages/api-contract/src/release.ts";
export const ENVELOPE_FILE = "packages/domain/src/events/envelope.ts";
const MIGRATIONS = "apps/api/migrations/";
const DO_SCHEMAS = "apps/api/src/do/schema/";

const MIGRATION_FILE = /^apps\/api\/migrations\/[^/]+\/[^/]+\.sql$/;
const RELEASE_TAG = /^release-([1-9][0-9]{0,8})$/;
// The form `checkoutRelease` in packages/cli/src/commands/upgrade.ts accepts.
const RELEASE_DECLARATION =
  /^(?:\r?\n)?export const FYRDEN_RELEASE = ([1-9][0-9]{0,8});(?:\r?\n)?$/;
const ENVELOPE_DECLARATION = /^export const ENVELOPE_FORMAT = ([0-9]+);$/m;
// Every declaration of ENVELOPE_FORMAT, in any form, across lines, through an export alias or
// inside a comment, so a stale plain copy cannot stand in for a live declaration written another way.
const ENVELOPE_DECLARING = /\b(?:(?:const|let|var)\s+|as\s+)ENVELOPE_FORMAT\b/g;

export interface ReleaseTag {
  tag: string;
  release: number;
}

interface Compared {
  tag: string;
  released: number;
  head: number;
  changes: readonly string[];
}

export type ReleaseBump =
  | { kind: "untagged" }
  | ({ kind: "passed" } & Compared)
  | ({ kind: "refused"; reason: string } & Compared);

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function fileAt(ref: string, path: string, cwd: string): string | undefined {
  try {
    return git(["show", "--end-of-options", `${ref}:${path}`], cwd);
  } catch {
    return undefined;
  }
}

/** The release `release.ts` names, read exactly as `fyrden upgrade` reads it. */
export function parseRelease(text: string): number | undefined {
  const commentEnd = text.startsWith("/*") ? text.indexOf("*/", 2) : -1;
  const declaration = text.startsWith("/*")
    ? commentEnd < 0
      ? ""
      : text.slice(commentEnd + 2)
    : text;
  const release = RELEASE_DECLARATION.exec(declaration)?.[1];
  return release === undefined ? undefined : Number(release);
}

function releaseAt(ref: string, cwd: string): number {
  const release = parseRelease(fileAt(ref, RELEASE_FILE, cwd) ?? "");
  if (release === undefined)
    throw new Error(
      `${RELEASE_FILE} at ${ref} must hold only a doc comment and \`export const FYRDEN_RELEASE = <n>;\`, the form fyrden upgrade reads`,
    );
  return release;
}

export function latestReleaseTag(cwd = process.cwd()): ReleaseTag | undefined {
  let latest: ReleaseTag | undefined;
  const tags = git(["for-each-ref", "--format=%(refname:strip=2)", "refs/tags/release-*"], cwd);
  for (const tag of tags.split("\n")) {
    const digits = RELEASE_TAG.exec(tag)?.[1];
    if (digits === undefined) continue;
    const release = Number(digits);
    if (!latest || release > latest.release) latest = { tag, release };
  }
  return latest;
}

/**
 * What `head` changed since it left the tagged release (`tag...head`), among the paths a
 * release must be numbered for: D1 migration files, Durable Object schemas, and the value of
 * `ENVELOPE_FORMAT`. The expected schema snapshots beside the migrations follow from them and
 * are not counted; neither is what the tag gained that `head` lacks.
 */
export function compatibilityChanges(tag: string, head: string, cwd = process.cwd()): string[] {
  let base: string;
  try {
    base = git(["merge-base", "--end-of-options", tag, head], cwd).trim();
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
    throw new Error(
      `${tag} and ${head} share no commit (a shallow clone, or unrelated history): fetch the full history and tags`,
    );
  }
  const paths = git(
    [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      "--end-of-options",
      base,
      head,
      "--",
      MIGRATIONS,
      DO_SCHEMAS,
    ],
    cwd,
  )
    .split("\0")
    .filter((path) => MIGRATION_FILE.test(path) || path.startsWith(DO_SCHEMAS));

  const format = (ref: string, required: boolean) => {
    const text = fileAt(ref, ENVELOPE_FILE, cwd) ?? "";
    const declarations = [...text.matchAll(ENVELOPE_DECLARING)];
    const [declaration] = declarations;
    if (declarations.length === 0 && !required) return undefined;
    const format = declarations.length === 1 ? text.match(ENVELOPE_DECLARATION)?.[1] : undefined;
    if (format !== undefined) return format;
    const found =
      declaration && declarations.length === 1
        ? `it is declared as \`${declaringLines(text, declaration)}\``
        : `it is declared ${declarations.length} times`;
    throw new Error(
      `${ENVELOPE_FILE} at ${ref} must declare ENVELOPE_FORMAT on exactly one line, as \`export const ENVELOPE_FORMAT = <n>;\`, but ${found}: update this check to watch where the envelope format is defined`,
    );
  };
  const headFormat = format(head, true);
  const baseFormat = format(base, false);
  if (baseFormat !== headFormat)
    paths.push(`${ENVELOPE_FILE}: ENVELOPE_FORMAT ${baseFormat ?? "(none)"} -> ${headFormat}`);
  return paths;
}

function declaringLines(text: string, declaration: RegExpExecArray): string {
  const start = text.lastIndexOf("\n", declaration.index) + 1;
  const end = text.indexOf("\n", declaration.index + declaration[0].length);
  return text
    .slice(start, end === -1 ? undefined : end)
    .replace(/\s+/g, " ")
    .trim();
}

function isAncestor(ancestor: string, descendant: string, cwd: string): boolean {
  try {
    git(["merge-base", "--is-ancestor", "--end-of-options", ancestor, descendant], cwd);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

export function checkReleaseBump(head: string, cwd = process.cwd()): ReleaseBump {
  const latest = latestReleaseTag(cwd);
  if (!latest) return { kind: "untagged" };
  const { tag, release: released } = latest;
  const ref = `refs/tags/${tag}`;
  const tagged = releaseAt(ref, cwd);
  const current = releaseAt(head, cwd);
  if (tagged !== released)
    return {
      kind: "refused",
      tag,
      released,
      head: current,
      changes: [],
      reason: `${tag} names a commit whose FYRDEN_RELEASE is ${tagged}: move the tag to the commit of release ${released}`,
    };
  const changes = compatibilityChanges(ref, head, cwd);
  const result: Compared = { tag, released, head: current, changes };
  if (current > released + 1)
    return {
      kind: "refused",
      ...result,
      reason: `FYRDEN_RELEASE is ${current}, but the latest release is ${tag}: a release increments it by one, to ${released + 1}`,
    };
  if (current < released && isAncestor(ref, head, cwd))
    return {
      kind: "refused",
      ...result,
      reason: `FYRDEN_RELEASE is ${current}, but ${head} contains ${tag}: a release number never goes back, so set it to ${released} or ${released + 1}`,
    };
  if (changes.length > 0 && current !== released + 1)
    return {
      kind: "refused",
      ...result,
      reason: `the changes above are not in ${tag}, so they need release ${released + 1}: set FYRDEN_RELEASE to ${released + 1} in ${RELEASE_FILE} (update the branch first if it is behind ${tag})`,
    };
  return { kind: "passed", ...result };
}

if (import.meta.main) {
  const [head] = process.argv.slice(2);
  if (!head) {
    console.error("usage: check-release-bump.ts <head>");
    process.exit(2);
  }
  const result = checkReleaseBump(head);
  if (result.kind === "untagged") {
    console.log(
      "Release bump: no release-<N> tag yet, so no release to compare with; nothing to check.",
    );
    process.exit(0);
  }
  const print = result.kind === "refused" ? console.error : console.log;
  for (const change of result.changes) print(`changed since ${result.tag}: ${change}`);
  if (result.kind === "refused") {
    console.error(`\n${result.reason}`);
    process.exit(1);
  }
  console.log(
    `Release bump: FYRDEN_RELEASE is ${result.head} at ${head}; latest tag ${result.tag}, ${result.changes.length} compatibility change(s) since.`,
  );
}
