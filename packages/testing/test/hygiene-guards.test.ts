import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import {
  type CallExpression,
  isCallExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isPropertyAccessExpression,
  isStringLiteral,
  isTemplateExpression,
  type Node,
  skipTrivia,
} from "typescript/unstable/ast";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CommentSpan,
  createSourceParser,
  type JsScan,
  type JsToken,
  type ParsedSource,
  scanSource,
  withoutTypeWrappers,
} from "../src/js-scan.js";

const root = resolve(import.meta.dirname, "../../..");
const SCAN_ROOTS = ["apps", "packages", "tools"] as const;
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const GENERATED_INPUT_EXCLUSIONS = [
  "!$TURBO_ROOT$/**/node_modules/**",
  "!$TURBO_ROOT$/**/.turbo/**",
  "!$TURBO_ROOT$/**/.react-router/**",
  "!$TURBO_ROOT$/**/.wrangler/**",
  "!$TURBO_ROOT$/**/coverage/**",
  "!$TURBO_ROOT$/**/dist/**",
  "!$TURBO_ROOT$/**/build/**",
  "!$TURBO_ROOT$/**/.vitest/**",
  "!$TURBO_ROOT$/**/*.tsbuildinfo",
  "!$TURBO_ROOT$/**/.stryker-tmp/**",
  "!$TURBO_ROOT$/**/reports/mutation/**",
  "!$TURBO_ROOT$/**/*.log",
  "!$TURBO_ROOT$/**/.dev.vars",
  "!$TURBO_ROOT$/**/.dev.vars.*",
  "!$TURBO_ROOT$/**/.env",
  "!$TURBO_ROOT$/**/.env.*",
  "!$TURBO_ROOT$/**/wrangler.deploy.jsonc",
  "!$TURBO_ROOT$/**/wrangler.e2e-*.jsonc",
  "!$TURBO_ROOT$/**/wrangler.schemathesis-*.jsonc",
];
const GENERATED = [/(^|\/)worker-configuration\.d\.ts$/, /^packages\/sdk\/src\/generated\.ts$/];
const TEST_FILE = [
  /^(?:apps|packages)\/[^/]+\/(?:test|fuzz)\//,
  /^tools\/ci\/(?:test|e2e|interop|conformance|schemathesis|runner|corpus)\//,
  /^tools\/loadtest\/test\//,
  /\.test\.[cm]?[jt]sx?$/,
];

interface SourceFile {
  readonly path: string;
  readonly text: string;
  readonly scan: JsScan;
  readonly wranglerConfigs: readonly number[];
}

interface Hit {
  readonly path: string;
  readonly offset: number;
}

type Detector = (file: SourceFile) => readonly number[];

interface Guard {
  readonly id: string;
  readonly applies: (path: string) => boolean;
  readonly detect: Detector;
  readonly fix: string;
}

const parser = createSourceParser();
afterAll(() => parser.close());

const isTestFile = (path: string) => TEST_FILE.some((pattern) => pattern.test(path));
const anyFile = () => true;

function isIdent(token: JsToken | undefined, value: string): boolean {
  return token?.kind === "ident" && token.value === value;
}

function isPunct(token: JsToken | undefined, value: string): boolean {
  return token?.kind === "punct" && token.value === value;
}

function memberCalls(object: string | null, property: string): Detector {
  return ({ scan: { tokens } }) =>
    tokens.flatMap((token, i) =>
      isIdent(token, property) &&
      isPunct(tokens[i - 1], ".") &&
      (object === null || isIdent(tokens[i - 2], object))
        ? [token.start]
        : [],
    );
}

function commentsMatching(pattern: RegExp, kinds: readonly CommentSpan["kind"][]): Detector {
  return ({ scan: { comments } }) =>
    comments.flatMap((comment) =>
      kinds.includes(comment.kind) && pattern.test(comment.text) ? [comment.start] : [],
    );
}

function unite(...detectors: Detector[]): Detector {
  return (file) => detectors.flatMap((detect) => detect(file)).sort((a, b) => a - b);
}

const todoMarkers = commentsMatching(/\b(?:TODO|FIXME|HACK|XXX)\b/, ["line", "block"]);

const emptyDocblocks = commentsMatching(/^\/\*\*[\s*]*\*\/$/, ["block"]);

const BIOME_DIRECTIVE = /^biome-ignore(?:-all|-start)?(?=\s|:|$)/;
const BIOME_DIRECTIVE_WITH_REASON = /^biome-ignore(?:-all|-start)?\s+[^:\s][^:]*:\s*\S/;

const biomeIgnoreWithoutReason: Detector = ({ scan: { comments } }) =>
  comments.flatMap((comment) => {
    const lines = comment.text
      .replace(/^\/\/|^\/\*+|\*\/$/g, "")
      .split(/\r\n|[\n\r\u2028\u2029]/)
      .map((line) => line.replace(/^\s*\*?\s*/, "").trim());
    return lines.some(
      (line) => BIOME_DIRECTIVE.test(line) && !BIOME_DIRECTIVE_WITH_REASON.test(line),
    )
      ? [comment.start]
      : [];
  });

const fixedFastCheckSeeds: Detector = ({ scan: { tokens } }) => {
  if (!tokens.some((token) => token.kind === "string" && token.value === "fast-check")) return [];
  const literalConstants = new Set(
    tokens.flatMap((token, i) =>
      isIdent(token, "const") &&
      tokens[i + 1]?.kind === "ident" &&
      isPunct(tokens[i + 2], "=") &&
      tokens[i + 3]?.kind === "number" &&
      isPunct(tokens[i + 4], ";")
        ? [tokens[i + 1]?.value ?? ""]
        : [],
    ),
  );
  const insideFastCheckCall = (i: number): boolean => {
    let depth = 0;
    for (let j = i - 1; j >= 0; j--) {
      if (isPunct(tokens[j], ")")) depth++;
      else if (isPunct(tokens[j], "(") && depth-- === 0)
        return isPunct(tokens[j - 2], ".") && isIdent(tokens[j - 3], "fc");
    }
    return false;
  };
  return tokens.flatMap((token, i) => {
    const value = isPunct(tokens[i + 2], "-") ? tokens[i + 3] : tokens[i + 2];
    return isIdent(token, "seed") &&
      isPunct(tokens[i + 1], ":") &&
      (value?.kind === "number" ||
        (value?.kind === "ident" && literalConstants.has(value.value))) &&
      insideFastCheckCall(i)
      ? [token.start]
      : [];
  });
};

const importsFastCheck = ({ scan: { tokens } }: SourceFile): boolean =>
  tokens.some(
    (token, i) =>
      token.kind === "string" &&
      token.value === "fast-check" &&
      (isIdent(tokens[i - 1], "from") ||
        (isPunct(tokens[i - 1], "(") && isIdent(tokens[i - 2], "import"))),
  );

const SHARED_SEED_SETUP = "packages/testing/src/fast-check-seed.ts";

function loadsSharedSeed(
  specifier: string,
  packageDir: string,
  files: ReadonlyMap<string, SourceFile>,
): boolean {
  if (specifier === "@fyrden/testing/fast-check-seed") return true;
  const path = posix.join(packageDir, specifier);
  if (path === SHARED_SEED_SETUP) return true;
  const setup = files.get(path);
  if (!setup) return false;
  const directory = posix.dirname(setup.path);
  return setup.scan.tokens.some(
    (token, i, tokens) =>
      token.kind === "string" &&
      isIdent(tokens[i - 1], "from") &&
      posix.join(directory, token.value.replace(/\.js$/, ".ts")) === SHARED_SEED_SETUP,
  );
}

function setupFileLists({ scan: { tokens } }: SourceFile): string[][] {
  return tokens.flatMap((token, i) => {
    if (!isIdent(token, "setupFiles") || !isPunct(tokens[i + 2], "[")) return [];
    const close = tokens.findIndex((other, j) => j > i && isPunct(other, "]"));
    return [
      tokens
        .slice(i + 3, close)
        .filter(({ kind }) => kind === "string")
        .map(({ value }) => value),
    ];
  });
}

const workerdProjects: Detector = ({ scan: { tokens } }) =>
  tokens.flatMap((token, i) =>
    isIdent(token, "cloudflareTest") && isPunct(tokens[i + 1], "(") ? [token.start] : [],
  );

const forwardedSeeds: Detector = ({ scan: { tokens } }) =>
  tokens.flatMap((token, i) =>
    isIdent(token, "FYRDEN_FC_SEED") &&
    isPunct(tokens[i + 1], ":") &&
    isIdent(tokens[i + 2], "process") &&
    isPunct(tokens[i + 3], ".") &&
    isIdent(tokens[i + 4], "env") &&
    isPunct(tokens[i + 5], ".") &&
    isIdent(tokens[i + 6], "FYRDEN_FC_SEED")
      ? [token.start]
      : [],
  );

function unseededPropertyPackages(sources: readonly SourceFile[]): string[] {
  const files = new Map(sources.map((file) => [file.path, file]));
  const packages = new Set(
    sources.filter(importsFastCheck).map(({ path }) => path.split("/").slice(0, 2).join("/")),
  );
  return [...packages].sort().flatMap((packageDir) => {
    const path = `${packageDir}/vitest.config.ts`;
    const config = files.get(path);
    const lists = config ? setupFileLists(config) : [];
    const workerd = config ? workerdProjects(config).length : 0;
    const registered =
      lists.length >= Math.max(1, workerd) &&
      lists.every((list) => list.some((name) => loadsSharedSeed(name, packageDir, files)));
    if (!config || !registered) return [`${path} does not register the shared fast-check seed`];
    return forwardedSeeds(config).length < workerd
      ? [`${path} does not pass FYRDEN_FC_SEED into workerd`]
      : [];
  });
}

const dateNowElapsed: Detector = ({ scan: { tokens } }) =>
  tokens.flatMap((token, i) =>
    isIdent(token, "Date") &&
    isPunct(tokens[i + 1], ".") &&
    isIdent(tokens[i + 2], "now") &&
    isPunct(tokens[i + 3], "(") &&
    isPunct(tokens[i + 4], ")") &&
    isPunct(tokens[i + 5], "-") &&
    !isPunct(tokens[i + 6], "-")
      ? [token.start]
      : [],
  );

function firstArgumentIsText(tokens: readonly JsToken[], open: number): boolean {
  let i = open + 1;
  let parens = 0;
  while (isPunct(tokens[i], "(")) {
    parens++;
    i++;
  }
  const arg = tokens[i];
  if (arg?.kind === "string") i++;
  else if (isPunct(arg, "`")) {
    i++;
    let depth = 0;
    while (i < tokens.length && !(depth === 0 && isPunct(tokens[i], "`"))) {
      if (isPunct(tokens[i], "{")) depth++;
      else if (isPunct(tokens[i], "}")) depth--;
      i++;
    }
    i++;
  } else return false;
  for (; parens > 0; parens--, i++) if (!isPunct(tokens[i], ")")) return false;
  return isPunct(tokens[i], ",") || isPunct(tokens[i], ")");
}

const stringEvalSetTimeout: Detector = ({ scan: { tokens } }) =>
  tokens.flatMap((token, i) =>
    isIdent(token, "setTimeout") &&
    isPunct(tokens[i + 1], "(") &&
    firstArgumentIsText(tokens, i + 1)
      ? [token.start]
      : [],
  );

const playwrightExpectImports: Detector = ({ scan: { tokens } }) => {
  const hits: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!isIdent(tokens[i], "import")) continue;
    let open = i + 1;
    if (tokens[open]?.kind === "ident" && isPunct(tokens[open + 1], ",")) open += 2;
    if (!isPunct(tokens[open], "{")) continue;
    let close = open + 1;
    while (close < tokens.length && !isPunct(tokens[close], "}")) close++;
    const source = tokens[close + 2];
    if (!isIdent(tokens[close + 1], "from") || source?.kind !== "string") continue;
    if (source.value !== "@playwright/test") continue;
    for (let j = open + 1; j < close; j++) {
      const specifierStart = j === open + 1 || isPunct(tokens[j - 1], ",");
      if (!specifierStart || isIdent(tokens[j], "type")) continue;
      const imported = tokens[j];
      if (imported && isIdent(imported, "expect")) hits.push(imported.start);
    }
  }
  return hits;
};

const pageStatusRoleWithoutName: Detector = ({ scan: { tokens } }) =>
  tokens.flatMap((token, i) => {
    const role = tokens[i + 2];
    if (!isIdent(token, "getByRole") || !isPunct(tokens[i + 1], "(")) return [];
    if (!isPunct(tokens[i - 1], ".") || !isIdent(tokens[i - 2], "page")) return [];
    if (role?.kind !== "string" || role.value !== "status") return [];
    if (isPunct(tokens[i + 3], ",") && !isPunct(tokens[i + 4], "{") && !isPunct(tokens[i + 4], ")"))
      return [];
    let depth = 0;
    for (let j = i + 1; j < tokens.length; j++) {
      const t = tokens[j];
      const memberStart =
        depth === 2 && (isPunct(tokens[j - 1], "{") || isPunct(tokens[j - 1], ","));
      const spread = isPunct(t, ".") && isPunct(tokens[j + 1], ".") && isPunct(tokens[j + 2], ".");
      if (memberStart && (spread || isPunct(t, "["))) return [];
      if (isPunct(t, "(") || isPunct(t, "{") || isPunct(t, "[")) depth++;
      else if (isPunct(t, ")") || isPunct(t, "}") || isPunct(t, "]")) {
        depth--;
        if (depth === 0) break;
      } else if (
        depth === 2 &&
        (isIdent(t, "name") || (t?.kind === "string" && t.value === "name")) &&
        (isPunct(tokens[j - 1], "{") || isPunct(tokens[j - 1], ","))
      ) {
        return [];
      }
    }
    return [token.start];
  });

const rawSqlExecAssignment: Detector = ({ scan: { tokens } }) =>
  tokens.flatMap((token, i) =>
    isIdent(token, "sql") &&
    isPunct(tokens[i + 1], ".") &&
    isIdent(tokens[i + 2], "exec") &&
    isPunct(tokens[i + 3], "=") &&
    !isPunct(tokens[i + 4], "=")
      ? [token.start]
      : [],
  );

const GENERATED_WRANGLER_CONFIG_IN_TREE =
  /^(?:apps|packages)\/[^`\n]*wrangler\.[^`\n/]*\$\{\}[^`\n/]*\.jsonc$/;

const PATH_CALLS = new Set(["join", "resolve"]);

function pathWithPlaceholders(node: Node): string | null {
  const literal = withoutTypeWrappers(node);
  if (isStringLiteral(literal) || isNoSubstitutionTemplateLiteral(literal)) return literal.text;
  if (!isTemplateExpression(literal)) return null;
  return (
    literal.head.text + literal.templateSpans.map((span) => `\${}${span.literal.text}`).join("")
  );
}

function calleeName(call: CallExpression): string | null {
  const callee = call.expression;
  if (isIdentifier(callee)) return callee.text;
  return isPropertyAccessExpression(callee) ? callee.name.text : null;
}

function isPathCallArgument(node: Node): boolean {
  const parent = node.parent;
  if (withoutTypeWrappers(parent) !== parent) return isPathCallArgument(parent);
  return (
    isCallExpression(parent) &&
    PATH_CALLS.has(calleeName(parent) ?? "") &&
    parent.arguments.some((arg) => arg === node)
  );
}

function wranglerConfigOffsets({ ast, text, offset }: ParsedSource): number[] {
  // Not "wrangler.": a template may escape the dot as \x2e or \u{2e}.
  if (!text.includes("wrangler")) return [];
  const hits = new Set<number>();
  const hit = (node: Node) => hits.add(skipTrivia(text, Math.max(0, node.pos - offset)));
  const visit = (node: Node): void => {
    if (
      isTemplateExpression(node) &&
      !isPathCallArgument(node) &&
      GENERATED_WRANGLER_CONFIG_IN_TREE.test(pathWithPlaceholders(node) ?? "")
    ) {
      hit(node);
    }
    const callee = isCallExpression(node) ? calleeName(node) : null;
    if (isCallExpression(node) && PATH_CALLS.has(callee ?? "")) {
      const args = node.arguments.map((arg) => ({
        expression: withoutTypeWrappers(arg),
        path: pathWithPlaceholders(arg),
      }));
      const lastAbsolute =
        callee === "resolve" ? args.findLastIndex(({ path }) => path?.startsWith("/")) : -1;
      const runs: { readonly expression: Node; readonly path: string }[][] = [[]];
      for (const { expression, path } of args.slice(Math.max(0, lastAbsolute))) {
        if (path === null) runs.push([]);
        else runs.at(-1)?.push({ expression, path });
      }
      const belowUnknownBase = (k: number): string => {
        const segments = (runs[k] ?? []).map(({ path }) => path).filter((part) => part !== "");
        const tail = posix.normalize(segments.join("/")).replace(/^(?:\.\.\/)+/, "");
        // Below an unknown base, join keeps a leading slash relative and keeps
        // a trailing separator; resolve drops trailing separators
        // (https://nodejs.org/api/path.html).
        const relative = k > 0 ? tail.replace(/^\/+/, "") : tail;
        return callee === "resolve" ? relative.replace(/\/+$/, "") : relative;
      };
      // A known final file name rules out every earlier run; an unknown or
      // `..`-only end leaves each run a candidate.
      const last = runs.length - 1;
      const finalSegment = runs[last]?.findLast(({ path }) => path !== "")?.path;
      const endsInSeparator = callee === "join" && finalSegment?.endsWith("/") === true;
      const named = !["", ".", ".."].includes(posix.basename(belowUnknownBase(last)));
      const candidates = endsInSeparator ? [] : named ? [last] : [...runs.keys()];
      for (const k of candidates) {
        const template = runs[k]?.find(({ expression }) => isTemplateExpression(expression));
        if (template && GENERATED_WRANGLER_CONFIG_IN_TREE.test(belowUnknownBase(k))) {
          hit(template.expression);
        }
      }
    }
    node.forEachChild(visit);
  };
  ast.forEachChild(visit);
  return [...hits].sort((a, b) => a - b);
}

const inTreeWranglerConfig: Detector = ({ wranglerConfigs }) => wranglerConfigs;

const TIMER_GLOBALS = ["setTimeout", "setInterval", "setImmediate"];
const TIMER_MODULES = ["node:timers", "node:timers/promises", "timers", "timers/promises"];

const GLOBAL_RECEIVERS = ["globalThis", "window", "self", "global"];

const timers: Detector = ({ scan: { tokens } }) =>
  tokens.flatMap((token, i) =>
    (token.kind === "ident" &&
      TIMER_GLOBALS.includes(token.value) &&
      (!isPunct(tokens[i - 1], ".") ||
        GLOBAL_RECEIVERS.some((receiver) => isIdent(tokens[i - 2], receiver))) &&
      !isIdent(tokens[i - 1], "type")) ||
    (token.kind === "string" &&
      TIMER_MODULES.includes(token.value) &&
      (isIdent(tokens[i - 1], "from") || isPunct(tokens[i - 1], "(")))
      ? [token.start]
      : [],
  );

const sectionBanners = commentsMatching(/^(?:\/\/|\/\*+)\s*(?:-{3,}|={3,})/, ["line", "block"]);

const MEMBER_MODIFIERS = new Set([
  "static",
  "async",
  "readonly",
  "override",
  "get",
  "set",
  "public",
  "protected",
]);

function skipDecorators(tokens: readonly JsToken[], start: number): number {
  let i = start;
  while (isPunct(tokens[i], "@")) {
    i++;
    while (tokens[i]?.kind === "ident" && isPunct(tokens[i + 1], ".")) i += 2;
    i++;
    if (!isPunct(tokens[i], "(")) continue;
    let depth = 0;
    do {
      if (isPunct(tokens[i], "(")) depth++;
      else if (isPunct(tokens[i], ")")) depth--;
      i++;
    } while (i < tokens.length && depth > 0);
  }
  return i;
}

const privateMemberDocblocks: Detector = ({ scan: { tokens, comments } }) => {
  const hits: number[] = [];
  let cursor = 0;
  for (const comment of comments) {
    if (comment.kind !== "block" || !comment.text.startsWith("/**")) continue;
    while (cursor < tokens.length && (tokens[cursor]?.start ?? 0) < comment.end) cursor++;
    let i = skipDecorators(tokens, cursor);
    while (tokens[i]?.kind === "ident" && MEMBER_MODIFIERS.has(tokens[i]?.value ?? "")) i++;
    if (isPunct(tokens[i], "*")) i++;
    const member = tokens[i];
    const privateKeyword = isIdent(member, "private") && tokens[i + 1]?.kind === "ident";
    if (member && (isPunct(member, "#") || privateKeyword)) hits.push(member.start);
  }
  return hits;
};

const STRICT_ZERO: readonly Guard[] = [
  {
    id: "TODO/FIXME/HACK/XXX markers in comments",
    applies: anyFile,
    detect: todoMarkers,
    fix: "Finish the work or open an issue; a marker in a comment is not tracked (AGENTS.md rule 11).",
  },
  {
    id: "empty /** */ docblocks",
    applies: anyFile,
    detect: emptyDocblocks,
    fix: "Delete the empty docblock (AGENTS.md rule 11).",
  },
  {
    id: "biome-ignore without a reason in test files",
    applies: isTestFile,
    detect: biomeIgnoreWithoutReason,
    fix: "Write `biome-ignore <rule>: <why the exception applies>` (AGENTS.md rule 7, docs/testing.md).",
  },
];

const BASELINED: readonly Guard[] = [
  {
    id: "Math.random in tests",
    applies: (path) => isTestFile(path) && path !== "packages/git-core/fuzz/run.fuzz.ts",
    detect: memberCalls("Math", "random"),
    fix: "Draw values from uniqueId() or a seeded generator so a failure replays (docs/testing.md, Flake triage).",
  },
  {
    id: "vi.waitFor / vi.waitUntil / expect.poll in tests",
    applies: isTestFile,
    detect: unite(
      memberCalls("vi", "waitFor"),
      memberCalls("vi", "waitUntil"),
      memberCalls("expect", "poll"),
    ),
    fix: "Wait on an explicit signal (a hook, a returned value, a round trip), not timed polling (AGENTS.md rule 7).",
  },
  {
    id: "Date.now() - elapsed-time arithmetic in tests",
    applies: isTestFile,
    detect: dateNowElapsed,
    fix: "Assert the work done (rows, commits walked, steps), never elapsed time (AGENTS.md rule 7).",
  },
  {
    id: "fixed fast-check seeds in tests",
    applies: isTestFile,
    detect: fixedFastCheckSeeds,
    fix: "Pass `seed: propertySeed(<fixed>)` from the shared fast-check-seed setup (packages/testing/src), so the nightly FYRDEN_FC_SEED reaches the property (docs/testing.md).",
  },
  {
    id: "page.unroute in tools/ci/e2e",
    applies: (path) => path.startsWith("tools/ci/e2e/"),
    detect: memberCalls(null, "unroute"),
    fix: "Route through `route` in tools/ci/e2e/web-stack.ts, which keeps a pass-through route on the page, so taking a helper's route off never leaves a held request with none (#103, docs/testing.md).",
  },
  {
    id: "string-eval setTimeout in tools/ci/e2e",
    applies: (path) => path.startsWith("tools/ci/e2e/"),
    detect: stringEvalSetTimeout,
    fix: "Pass a function, not a string; drive page timers with Playwright's clock (docs/testing.md).",
  },
  {
    id: "expect imported from @playwright/test in tools/ci/e2e",
    applies: (path) => path.startsWith("tools/ci/e2e/"),
    detect: playwrightExpectImports,
    fix: "Assert on pages with `see` from tools/ci/e2e/web-stack.ts (20 s) instead of Playwright's expect and its 5 s default (docs/testing.md, Flake triage).",
  },
  {
    id: 'page.getByRole("status") without a name in tools/ci/e2e',
    applies: (path) => path.startsWith("tools/ci/e2e/"),
    detect: pageStatusRoleWithoutName,
    fix: 'Scope the status to its form or region (form.getByRole("status")), or label the region and match it by name, so another live region on the page cannot answer.',
  },
  {
    id: "raw sql.exec assignment in apps/api/test outside helpers",
    applies: (path) =>
      path.startsWith("apps/api/test/") && !path.startsWith("apps/api/test/helpers/"),
    detect: rawSqlExecAssignment,
    fix: "Move the SQL interception into a helper under apps/api/test/helpers/ that restores it in a finally.",
  },
  {
    id: "temporary wrangler.*.jsonc written under apps/ or packages/",
    applies: anyFile,
    detect: inTreeWranglerConfig,
    fix: "Write a generated Wrangler config to a temporary directory, not the source tree a parallel run reads.",
  },
  {
    id: "timers in tools/loadtest/test",
    applies: (path) => path.startsWith("tools/loadtest/test/"),
    detect: timers,
    fix: "Wait on an explicit signal; tools/loadtest/test is outside Biome's timer rule, so this guard stands in (AGENTS.md rule 7).",
  },
  {
    id: "dashed or ruled section banners in comments",
    applies: anyFile,
    detect: sectionBanners,
    fix: "Split the file or name the functions instead of drawing a banner (AGENTS.md rule 11).",
  },
  {
    id: "docblocks on #private or private members",
    applies: anyFile,
    detect: privateMemberDocblocks,
    fix: "Name the private helper precisely and drop its docblock; keep only a contract other modules rely on (AGENTS.md rule 11).",
  },
];

function globPattern(glob: string): RegExp {
  const segments = glob.split("/").map((segment, index, all) => {
    const last = index === all.length - 1;
    if (segment === "**") return last ? ".*" : "(?:[^/]+/)*";
    const literal = segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*");
    return last ? literal : `${literal}/`;
  });
  return new RegExp(`^${segments.join("")}$`);
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

function repositorySources(): SourceFile[] {
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...SCAN_ROOTS],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const paths = listed
    .split("\0")
    .filter((path) => SOURCE_FILE.test(path) && !GENERATED.some((pattern) => pattern.test(path)))
    .filter((path) => existsSync(resolve(root, path)))
    .sort();
  const sources = parser.parse(
    paths.map((path) => ({ path, text: readFileSync(resolve(root, path), "utf8") })),
  );
  return sources.map(sourceFile);
}

function hitsOf(files: readonly SourceFile[], guard: Guard): Hit[] {
  return files
    .filter(({ path }) => guard.applies(path))
    .flatMap((file) => guard.detect(file).map((offset) => ({ path: file.path, offset })));
}

function report(files: readonly SourceFile[], hits: readonly Hit[]): string[] {
  const byPath = new Map(files.map((file) => [file.path, file.text]));
  return hits.map(({ path, offset }) => `${path}:${lineOf(byPath.get(path) ?? "", offset)}`);
}

function sourceFile(source: ParsedSource): SourceFile {
  return {
    path: source.path,
    text: source.text,
    scan: scanSource(source),
    wranglerConfigs: wranglerConfigOffsets(source),
  };
}

function fileOf(path: string, text: string): SourceFile {
  const [parsed] = parser.parse([{ path, text }]);
  if (parsed === undefined) throw new Error(`no parse for ${path}`);
  return sourceFile(parsed);
}

interface BaselineEntry {
  readonly path: string;
  readonly snippet: string;
}

interface BaselineOccurrence extends BaselineEntry {
  readonly line: number;
}

function baselineEntries(files: readonly SourceFile[], guard: Guard): BaselineOccurrence[] {
  const byPath = new Map(files.map((file) => [file.path, file.text]));
  return hitsOf(files, guard).map(({ path, offset }) => {
    const text = byPath.get(path) ?? "";
    const start = text.lastIndexOf("\n", offset - 1) + 1;
    const end = text.indexOf("\n", offset);
    return {
      path,
      line: lineOf(text, offset),
      snippet: text
        .slice(start, end < 0 ? undefined : end)
        .trim()
        .replace(/\s+/g, " "),
    };
  });
}

function baselineReport(
  expected: readonly BaselineEntry[],
  actual: readonly BaselineOccurrence[],
): string[] {
  const remaining = [...expected];
  const added: string[] = [];
  for (const entry of actual) {
    const index = remaining.findIndex(
      ({ path, snippet }) => path === entry.path && snippet === entry.snippet,
    );
    if (index < 0) added.push(`Added: ${entry.path}:${entry.line}: ${entry.snippet}`);
    else remaining.splice(index, 1);
  }
  return [
    ...added,
    ...remaining.map(
      ({ path, snippet }) => `Removed: ${path}: ${snippet}. Remove this baseline entry.`,
    ),
  ];
}

describe("hygiene location baseline", () => {
  const guard = BASELINED.find(({ id }) => id === "Math.random in tests");
  if (guard === undefined) throw new Error("missing random guard");
  const original = fileOf("apps/api/test/original.test.ts", "const value = Math.random();");
  const baseline = baselineEntries([original], guard);

  it("rejects a swap and names the added location", () => {
    const replacement = fileOf("apps/api/test/replacement.test.ts", original.text);
    expect(baselineReport(baseline, baselineEntries([replacement], guard))).toEqual([
      "Added: apps/api/test/replacement.test.ts:1: const value = Math.random();",
      "Removed: apps/api/test/original.test.ts: const value = Math.random();. Remove this baseline entry.",
    ]);
  });

  it("allows unrelated lines above a match and whitespace changes", () => {
    const edited = fileOf(
      original.path,
      "const unrelated = 1;\n\n  const value = Math.random();  ",
    );
    expect(baselineReport(baseline, baselineEntries([edited], guard))).toEqual([]);
  });

  it("rejects another occurrence of the same matching line", () => {
    const duplicated = fileOf(original.path, `${original.text}\n${original.text}`);
    expect(baselineReport(baseline, baselineEntries([duplicated], guard))).toEqual([
      "Added: apps/api/test/original.test.ts:2: const value = Math.random();",
    ]);
  });

  it("reports removing one of two identical matching lines", () => {
    const duplicated = fileOf(original.path, `${original.text}\n${original.text}`);
    expect(baselineReport(baselineEntries([duplicated], guard), baseline)).toEqual([
      "Removed: apps/api/test/original.test.ts: const value = Math.random();. Remove this baseline entry.",
    ]);
  });
});

function isBaselineEntry(value: unknown): value is BaselineEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "path" in value &&
    typeof value.path === "string" &&
    "snippet" in value &&
    typeof value.snippet === "string"
  );
}

function parseBaseline(value: unknown): Record<string, BaselineEntry[]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("hygiene-baseline.json must contain an object of guard entries");
  }
  return Object.fromEntries(
    Object.entries(value).map(([id, entries]: [string, unknown]) => {
      if (!Array.isArray(entries) || !entries.every(isBaselineEntry)) {
        throw new Error(
          `hygiene-baseline.json: ${id} must contain an array of string paths and snippets`,
        );
      }
      return [id, entries] as const;
    }),
  );
}

describe("hygiene baseline validation", () => {
  it("accepts arrays of paths and snippets", () => {
    const baseline = { rule: [{ path: "probe.ts", snippet: "call();" }] };
    expect(parseBaseline(baseline)).toEqual(baseline);
  });

  it.each(
    [
      null,
      [],
      { rule: null },
      { rule: [{}] },
      { rule: [null] },
      { rule: [{ path: 1, snippet: "call();" }] },
      { rule: [{ path: "probe.ts", snippet: false }] },
    ].map((value) => [value] as const),
  )("rejects malformed baseline data: %j", (value) => {
    expect(() => parseBaseline(value)).toThrow("hygiene-baseline.json");
  });
});

describe("private member baseline identities", () => {
  const guard = BASELINED.find(({ id }) => id === "docblocks on #private or private members");
  if (guard === undefined) throw new Error("missing private member guard");
  const original = fileOf(
    "packages/probe/src/probe.ts",
    ["class Probe {", "/**", " * Kept.", " */", "#first() {}", "#second() {}", "}"].join("\n"),
  );
  const baseline = baselineEntries([original], guard);

  it("rejects moving a multiline docblock between private members in one file", () => {
    const moved = fileOf(
      original.path,
      ["class Probe {", "#first() {}", "/**", " * Kept.", " */", "#second() {}", "}"].join("\n"),
    );
    expect(baselineReport(baseline, baselineEntries([moved], guard))).toEqual([
      "Added: packages/probe/src/probe.ts:6: #second() {}",
      "Removed: packages/probe/src/probe.ts: #first() {}. Remove this baseline entry.",
    ]);
  });

  it("keeps multiline identities through CRLF and unrelated lines above", () => {
    const edited = fileOf(
      original.path,
      ["const unrelated = 1;", ...original.text.split("\n")].join("\r\n"),
    );
    const actual = baselineEntries([edited], guard);
    expect(actual[0]?.line).toBe(6);
    expect(baselineReport(baseline, actual)).toEqual([]);
  });
});

describe("repository hygiene guards", () => {
  let files: readonly SourceFile[] = [];
  let baseline: Record<string, BaselineEntry[]> = {};
  // Parsing every source tree takes a few seconds alone and several times
  // that while every package's tests share CI's runner.
  beforeAll(() => {
    files = repositorySources();

    baseline = parseBaseline(
      JSON.parse(readFileSync(resolve(import.meta.dirname, "hygiene-baseline.json"), "utf8")),
    );
  }, 120_000);

  it("scans the source trees", () => {
    expect(files.some(({ path }) => path.startsWith("apps/web/app/"))).toBe(true);
    expect(files.some(({ path }) => path.startsWith("tools/ci/e2e/"))).toBe(true);
    expect(files.some(({ path }) => path.startsWith("tools/loadtest/test/"))).toBe(true);
    expect(files.some(({ path }) => path === "packages/git-core/fuzz/run.fuzz.ts")).toBe(true);
  });

  it.each(STRICT_ZERO.map((guard) => [guard.id, guard] as const))("has no %s", (_, guard) => {
    const found = report(files, hitsOf(files, guard));
    expect(found, `${guard.id}. ${guard.fix}`).toEqual([]);
  });

  it("baselines exactly the configured guards", () => {
    expect(Object.keys(baseline).sort()).toEqual(BASELINED.map(({ id }) => id).sort());
  });

  it.each(BASELINED.map((guard) => [guard.id, guard] as const))("adds no new %s", (_, guard) => {
    expect(
      baselineReport(baseline[guard.id] ?? [], baselineEntries(files, guard)),
      `${guard.id}. ${guard.fix}`,
    ).toEqual([]);
  });

  it("seeds every package's property tests through the shared setup", () => {
    expect(
      unseededPropertyPackages(files),
      "Add @fyrden/testing/fast-check-seed to setupFiles, and FYRDEN_FC_SEED to test.env under workerd.",
    ).toEqual([]);
  });

  it("declares every scanned tree in the test and coverage Turbo inputs, excluding only generated output", () => {
    const turbo = JSON.parse(
      readFileSync(resolve(root, "packages/testing/turbo.json"), "utf8").replace(
        /^\s*\/\/.*$/gm,
        "",
      ),
    ) as { tasks: Record<string, { inputs?: string[] }> };
    for (const task of ["test", "test:coverage"]) {
      const inputs = turbo.tasks[task]?.inputs ?? [];
      for (const tree of SCAN_ROOTS) {
        expect(inputs, `${task} -> ${tree}`).toContain(`$TURBO_ROOT$/${tree}/**`);
      }
      const exclusions = inputs.filter((input) => input.startsWith("!")).sort();
      expect(exclusions, task).toEqual([...GENERATED_INPUT_EXCLUSIONS].sort());
    }
    const excluded = GENERATED_INPUT_EXCLUSIONS.map((glob) =>
      globPattern(glob.slice("!$TURBO_ROOT$/".length)),
    );
    expect(files.filter(({ path }) => excluded.some((pattern) => pattern.test(path)))).toEqual([]);
  });

  it("scans every file into ordered tokens and comments inside the source", () => {
    const disordered = files.filter(({ text, scan: { tokens, comments } }) => {
      const tokensOrdered = tokens.every(
        (token, k) => k === 0 || (tokens[k - 1]?.start ?? 0) <= token.start,
      );
      const commentsOrdered = comments.every(
        (comment, k) => k === 0 || (comments[k - 1]?.end ?? 0) <= comment.start,
      );
      const inside =
        tokens.every(({ start }) => start >= 0 && start < text.length) &&
        comments.every(({ start, end }) => start >= 0 && start < end && end <= text.length);
      return !tokensOrdered || !commentsOrdered || !inside;
    });
    expect(disordered.map(({ path }) => path)).toEqual([]);
  });
});

const withInterpolation = (text: string) => text.replaceAll("%{", "${");

describe("hygiene detectors", () => {
  const count = (detect: Detector, text: string, path = "probe.ts") =>
    detect(fileOf(path, withInterpolation(text))).length;

  it("reads comments, not strings, regex literals or JSX text", () => {
    expect(count(todoMarkers, "// TODO: later\n/* FIXME */\nconst s = 'TODO';")).toBe(2);
    expect(count(todoMarkers, "const r = /\\/\\/ TODO/;\nconst t = `// HACK %{x}`;")).toBe(0);
    expect(count(todoMarkers, "if (ready) /[// TODO]/.test(value);")).toBe(0);
    expect(count(todoMarkers, "const half = 8 / 2 /* TODO */;")).toBe(1);
    expect(count(todoMarkers, "i++ / 2 // TODO")).toBe(1);
    expect(count(todoMarkers, "const s = 'a\\\r\n// TODO';")).toBe(0);
    expect(count(todoMarkers, "const page = <code>https://example.com/TODO</code>;", "p.tsx")).toBe(
      0,
    );
    expect(count(todoMarkers, "const page = <main><a>Visit</a>{/* TODO */}</main>;", "p.tsx")).toBe(
      1,
    );
    expect(count(todoMarkers, "const s = <p>Don't</p>;\n// TODO", "p.tsx")).toBe(1);
    expect(count(todoMarkers, "const f = <T,>(x: T) => x; // TODO", "p.tsx")).toBe(1);
    expect(count(todoMarkers, "type Fn = <T>(x: T) => T;\n// TODO", "p.tsx")).toBe(1);
    expect(count(todoMarkers, 'const a = <Input<Value> label="x" />;\n// TODO', "p.tsx")).toBe(1);
    expect(count(todoMarkers, "const f = <T /* one */ extends object>(x: T) => x;", "p.tsx")).toBe(
      0,
    );
    expect(count(todoMarkers, "metrics.if() / 2 /* TODO */;")).toBe(1);
    expect(count(todoMarkers, "for await (const x of xs) /[// TODO]/.test(x);")).toBe(0);
    expect(count(todoMarkers, "const s = 'a\u2028// TODO';")).toBe(0);
    expect(count(todoMarkers, "const café = 8; const half = café / 2 /* TODO */;")).toBe(1);
    expect(
      count(todoMarkers, "export default <span>https://example.com/TODO</span>;", "p.tsx"),
    ).toBe(0);
    expect(count(emptyDocblocks, "/** */\n/**\n *\n */\n/** Kept. */\n/**/")).toBe(2);
    expect(count(sectionBanners, "// ---- Setup ----\n/* ==== */\n// -- not a banner")).toBe(2);
  });

  it("requires a reason on biome-ignore directives", () => {
    const text = [
      "// biome-ignore lint/style/noRestrictedGlobals: a test of the timeout itself",
      "// biome-ignore lint/style/noRestrictedGlobals",
      "// biome-ignore lint/style/noRestrictedGlobals:",
      "/* biome-ignore-all lint/x: reason */",
      "// biome-ignore lint/suspicious/noDebugger lint/correctness/noUnusedVariables: one reason",
      "/*\n * biome-ignore lint/x\n */",
      "/*\n * biome-ignore lint/x: reason\n */",
      "/* biome-ignore lint/x\u2028reason: not on the directive line */",
      "// see the biome-ignore above",
    ].join("\n");
    expect(count(biomeIgnoreWithoutReason, text)).toBe(4);
  });

  it("finds each flaky idiom in code", () => {
    const random = memberCalls("Math", "random");
    expect(count(random, "Math.random(); // Math.random()")).toBe(1);
    expect(count(random, "`v%{Math}`.random();")).toBe(0);
    expect(count(dateNowElapsed, "const ms = Date.now() - start; Date.now() --x;")).toBe(1);
    const seeded = [
      'import fc from "fast-check";',
      "const SEED = 7;",
      "const OWN = propertySeed(9);",
      "fc.assert(p, { seed: 3 });",
      "fc.assert(p, { seed: SEED });",
      "fc.assert(p, { seed: OWN, numRuns: 5 });",
      "fc.assert(p, { seed: propertySeed(4) });",
    ].join("\n");
    expect(count(fixedFastCheckSeeds, seeded)).toBe(2);
    expect(count(fixedFastCheckSeeds, "buildRepo(repo, { seed: 3 });")).toBe(0);
    expect(
      count(
        fixedFastCheckSeeds,
        'import fc from "fast-check";\nfc.assert(p, { seed: -7 });\nfc.assert(p, { seed: propertySeed(-7) });',
      ),
    ).toBe(1);
    expect(
      count(fixedFastCheckSeeds, `${seeded}\nawait buildRepo(repo, { seed: SEED, files: f(1) });`),
    ).toBe(2);
    expect(
      count(
        stringEvalSetTimeout,
        "setTimeout('x()', 1); setTimeout(`y`); window.setTimeout((\"z()\"), 0); setTimeout(f);",
      ),
    ).toBe(3);
    expect(count(stringEvalSetTimeout, "setTimeout('a' === b ? f : g, 1);")).toBe(0);
    expect(
      count(
        playwrightExpectImports,
        'import {\n  type Page,\n  expect as see,\n} from "@playwright/test";\nimport { expect } from "vitest";',
      ),
    ).toBe(1);
    expect(
      count(
        playwrightExpectImports,
        'import { test as expect, type expect as E } from "@playwright/test";',
      ),
    ).toBe(0);
    expect(
      count(
        playwrightExpectImports,
        'import playwright, { expect as pw } from "@playwright/test";',
      ),
    ).toBe(1);
    expect(
      count(
        pageStatusRoleWithoutName,
        [
          'page.getByRole("status");',
          'page.getByRole("status",);',
          'page.getByRole("status", {});',
          'page.getByRole("status", { name: "Saved" });',
          'page.getByRole("status", { exact: true, name });',
          'page.getByRole("status", { "name": "Saved" });',
          'page.getByRole("status", { "exact": true });',
          'page.getByRole("status", statusOptions);',
          'page.getByRole("status", (statusOptions));',
          'page.getByRole("status", options.status);',
          'page.getByRole("status", { ...statusOptions });',
          'page.getByRole("status", { exact: true, [key]: "Saved" });',
          'page.getByRole("status", { exact: opts.exact });',
          'form.getByRole("status");',
        ].join("\n"),
      ),
    ).toBe(5);
    expect(count(rawSqlExecAssignment, "sql.exec = spy; if (sql.exec === spy) {}")).toBe(1);
    for (const [text, hits] of [
      ["join(root, `apps/api/wrangler.e2e-%{id}.jsonc`);", 1],
      ["// `apps/api/wrangler.%{x}.jsonc`", 0],
      ['const path = "apps/api/wrangler.deploy.jsonc";', 0],
      ["join(tmp, `wrangler.%{id}.jsonc`);", 0],
      ['join(root, "apps/api", `wrangler.e2e-%{id}.jsonc`);', 1],
      ['path.resolve(root, "packages", "sdk", `wrangler.%{id}.jsonc`);', 1],
      ['join(tmp, "wrangler", `config-%{id}.jsonc`);', 0],
      ["if (ok) {}\n`apps/api/wrangler.%{id}.jsonc`;", 1],
      ['join(root, ("apps/api"), (`wrangler.%{id}.jsonc`));', 1],
      ["`apps/api/wrangler.%{`%{a}-%{b}`}.jsonc`;", 1],
      ['join(root, "packages", `apps/api/wrangler.%{id}.jsonc`);', 1],
      ['join(root, "apps/api", `wrangler.%{id}.jsonc`, "..", "fixtures", "config.json");', 0],
      ['join(root, "./apps/api", `wrangler.%{id}.jsonc`);', 1],
      ['join(root, "apps/api", `wrangler.%{id}.jsonc`, "");', 1],
      ['resolve(root, "apps/api", `wrangler.%{id}.jsonc`, "");', 1],
      ['join(root, `apps/api/wrangler.%{id}.jsonc`, "..", "fixtures", "config.json");', 0],
      ['join(root, (`apps/api/wrangler.%{id}.jsonc`), "..", "x.json");', 0],
      ['join(root, `apps/api/wrangler.%{id}.jsonc`, "fixtures", "config.jsonc");', 0],
      ['join(repoToolsDirectory, "..", `apps/api/wrangler.e2e-%{id}.jsonc`);', 1],
      ['join(repoToolsDirectory, "../..", `apps/api/wrangler.e2e-%{id}.jsonc`);', 1],
      ['join(repoToolsDirectory, "..", "apps/api", `wrangler.e2e-%{id}.jsonc`);', 1],
      [
        'join(repoToolsDirectory, "..", `apps/api/wrangler.%{id}.jsonc`, "..", "fixtures", "config.json");',
        0,
      ],
      ['resolve(repoRoot, "apps/api", `/tmp/wrangler.e2e-%{id}.jsonc`);', 0],
      ['resolve(repoRoot, "apps/api", "/tmp", `wrangler.e2e-%{id}.jsonc`);', 0],
      ['join(repoRoot, "apps/api", `/tmp/wrangler.e2e-%{id}.jsonc`);', 1],
      ['resolve("/tmp", repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`);', 1],
      ['join(root, "apps/api" as const, `wrangler.%{id}.jsonc` satisfies string);', 1],
      ['resolve(repoRoot, `apps/api/wrangler.e2e-%{id}.jsonc`, "./");', 1],
      ['resolve(repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`, ".//");', 1],
      ['join(repoRoot, `apps/api/wrangler.e2e-%{id}.jsonc`, "./");', 0],
      ['join(repoRoot, "/apps/api", `wrangler.e2e-%{id}.jsonc`);', 1],
      ["join(repoRoot, `/apps/api/wrangler.e2e-%{id}.jsonc`);", 1],
      ['join("/apps/api", `wrangler.e2e-%{id}.jsonc`);', 0],
      ['resolve(repoRoot, "/apps/api", `wrangler.e2e-%{id}.jsonc`);', 0],
      ['join(repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`, subdir, "config.json");', 0],
      ['resolve(repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`, subdir, "config.json");', 0],
      ['join(repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`, subdir);', 1],
      ['join(repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`, subdir, "");', 1],
      ['join(repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`, subdir, "..");', 1],
      ['join(repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`, subdir, "/");', 0],
      ['join(repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`, subdir, "..", "/");', 0],
      ['join(repoRoot, "apps/api", `wrangler.e2e-%{id}.jsonc`, subdir, "/", "");', 0],
      ["join(repoRoot, `apps/api/wrangler\\x2ee2e-%{id}.jsonc`);", 1],
      ["join(repoRoot, `apps/api/wrangler\\u{2E}e2e-%{id}.jsonc`);", 1],
      ["join(repoRoot, `apps/api/wrangler\\\n.e2e-%{id}.jsonc`);", 1],
    ] as const) {
      expect(count(inTreeWranglerConfig, text), text).toBe(hits);
    }
    expect(
      count(
        timers,
        'setInterval(f, 1); import { setTimeout } from "node:timers/promises"; globalThis.setTimeout(f, 0); clock.setTimeout(f);',
      ),
    ).toBe(4);
    expect(
      count(
        timers,
        '<X setTimeout="ready" data-setInterval={1} onClick={() => setImmediate(f)} />;',
        "probe.tsx",
      ),
    ).toBe(1);
    expect(
      count(
        timers,
        "<setTimeout>ready</setTimeout>; <setInterval />; <div>{setImmediate(f)}</div>;",
        "probe.tsx",
      ),
    ).toBe(1);
  });

  describe("property tests without the shared seed", () => {
    const property = fileOf("apps/probe/test/a.test.ts", 'import fc from "fast-check";');
    const config = (text: string) => fileOf("apps/probe/vitest.config.ts", text);
    const seeded = 'setupFiles: ["./a.ts", "@fyrden/testing/fast-check-seed"]';
    const unregistered = [
      "apps/probe/vitest.config.ts does not register the shared fast-check seed",
    ];

    it("refuses a package with no config, no setup files, or one project without the seed", () => {
      expect(unseededPropertyPackages([property])).toEqual(unregistered);
      for (const text of [
        "export default { test: {} };",
        'export default { test: { setupFiles: ["./test/setup/other.ts"] } };',
        `export default [{ ${seeded} }, { setupFiles: ["./a.ts"] }];`,
        `// ${seeded}`,
      ])
        expect(unseededPropertyPackages([property, config(text)]), text).toEqual(unregistered);
      expect(
        unseededPropertyPackages([property, config(`export default { test: { ${seeded} } };`)]),
      ).toEqual([]);
    });

    it("accepts a package's own setup file only when it re-exports the shared one", () => {
      const own = config('export default { setupFiles: ["./test/setup/seed.ts"] };');
      const setup = (text: string) => fileOf("apps/probe/test/setup/seed.ts", text);
      const shared = '"../../../../packages/testing/src/fast-check-seed.js"';
      expect(
        unseededPropertyPackages([property, own, setup(`export { propertySeed } from ${shared};`)]),
      ).toEqual([]);
      expect(
        unseededPropertyPackages([property, own, setup("fc.configureGlobal({ seed: 1 });")]),
      ).toEqual(unregistered);
    });

    it("requires a workerd config to pass the seed in", () => {
      const workerd = (env: string) =>
        config(`export default { plugins: [cloudflareTest({})], test: { ${env}${seeded} } };`);
      expect(unseededPropertyPackages([property, workerd("")])).toEqual([
        "apps/probe/vitest.config.ts does not pass FYRDEN_FC_SEED into workerd",
      ]);
      expect(
        unseededPropertyPackages([
          property,
          workerd("env: { FYRDEN_FC_SEED: process.env.FYRDEN_FC_SEED }, "),
        ]),
      ).toEqual([]);
    });

    it("refuses a workerd config that only mentions the seed, or leaves one project without it", () => {
      const env = "env: { FYRDEN_FC_SEED: process.env.FYRDEN_FC_SEED }";
      const unforwarded = ["apps/probe/vitest.config.ts does not pass FYRDEN_FC_SEED into workerd"];
      for (const mention of [
        'env: { NOTE: "FYRDEN_FC_SEED: process.env.FYRDEN_FC_SEED" }',
        'env: { FYRDEN_FC_SEED: "1" }',
        "env: { OTHER: process.env.FYRDEN_FC_SEED }",
      ]) {
        const text = `export default { plugins: [cloudflareTest({})], test: { ${mention}, ${seeded} } };`;
        expect(unseededPropertyPackages([property, config(text)]), mention).toEqual(unforwarded);
      }
      const project = (test: string) => `{ plugins: [cloudflareTest({})], test: { ${test} } }`;
      const projects = (second: string) =>
        config(`export default [${project(`${env}, ${seeded}`)}, ${project(second)}];`);
      expect(unseededPropertyPackages([property, projects(env)])).toEqual(unregistered);
      expect(unseededPropertyPackages([property, projects(seeded)])).toEqual(unforwarded);
      expect(unseededPropertyPackages([property, projects(`${env}, ${seeded}`)])).toEqual([]);
    });

    it.each([
      ["a renamed import", "test/a.test.ts", 'import check from "fast-check";\ncheck.assert(p);'],
      ["a named import", "test/a.test.ts", 'import { assert } from "fast-check";\nassert(p);'],
      ["a dynamic import", "test/a.test.ts", 'const fc = await import("fast-check");'],
      ["a test helper", "test/arbitraries.ts", 'import fc from "fast-check";'],
      ["an exported contract", "testing/contracts/a.ts", 'import fc from "fast-check";'],
    ])("finds %s", (_, path, text) => {
      expect(unseededPropertyPackages([fileOf(`apps/probe/${path}`, text)])).toEqual(unregistered);
    });

    it("ignores a mention in a string or comment", () => {
      const text = `const fixture = 'import fc from "fast-check";';\n// import fc from "fast-check";\nconst name = "fast-check";`;
      expect(unseededPropertyPackages([fileOf("apps/probe/test/a.test.ts", text)])).toEqual([]);
    });
  });

  it("matches Turbo exclusion globs by path segment", () => {
    expect(globPattern("**/.env.*").test("apps/api/.env.local")).toBe(true);
    expect(globPattern("**/.env.*").test("apps/web/app/.env-check.ts")).toBe(false);
    expect(globPattern("**/node_modules/**").test("apps/api/node_modules/.bin/tsc")).toBe(true);
    expect(globPattern("**/*.log").test("tools/ci/run.log")).toBe(true);
    expect(globPattern("**/dist/**").test("packages/sdk/src/distance.ts")).toBe(false);
  });

  it("finds docblocks on private members only", () => {
    const text = [
      "class A {",
      "  /** Private. */",
      "  #helper() {}",
      "  /** Private too. */",
      "  private static async other() {}",
      "  /** Decorated. */",
      "  @memo()",
      "  private cached = 1;",
      "  /** A public method named private. */",
      "  private() {}",
      "  /** Public contract. */",
      "  run() {}",
      "}",
    ].join("\n");
    expect(count(privateMemberDocblocks, text)).toBe(3);
  });
});
