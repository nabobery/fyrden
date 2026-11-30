import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "../../..");

interface DryRunTask {
  readonly taskId: string;
  readonly task: string;
  readonly package: string;
  readonly directory: string;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly dependencies: readonly string[];
}

interface DryRunOutput {
  readonly globalCacheInputs?: {
    readonly files?: Readonly<Record<string, unknown>>;
  };
  readonly tasks: readonly DryRunTask[];
}

export interface CrossPackageRead {
  readonly file: string;
  readonly target: string;
  readonly isDirectory: boolean;
}

type Token =
  | { readonly kind: "ident"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "punct"; readonly value: string };

const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]s|tsx)$/;

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

function repoRelative(absPath: string): string | null {
  const rel = toPosix(relative(root, absPath));
  if (rel === "" || rel === "." || rel.startsWith("../") || rel === "..") return null;
  if (rel === "node_modules" || rel.startsWith("node_modules/")) return null;
  return rel;
}

function resolveExistingTarget(
  absPath: string,
): { readonly path: string; readonly isDirectory: boolean } | null {
  const candidates = [absPath];
  if (absPath.endsWith(".js")) {
    candidates.push(`${absPath.slice(0, -3)}.ts`, `${absPath.slice(0, -3)}.tsx`);
  } else if (absPath.endsWith(".mjs")) {
    candidates.push(`${absPath.slice(0, -4)}.mts`);
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const rel = repoRelative(candidate);
    if (!rel) return null;
    return { path: rel, isDirectory: statSync(candidate).isDirectory() };
  }
  return null;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentContinue(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

/**
 * Tokenize JS/TS code into identifiers, string literals, and punctuation while
 * stripping comments and keeping string interiors opaque so code embedded in
 * string literals is never mistaken for real imports or filesystem reads.
 */
function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const code = source.charCodeAt(i);
    if (code <= 32) {
      i++;
      continue;
    }
    if (code === 47) {
      const next = source.charCodeAt(i + 1);
      if (next === 47) {
        const nl = source.indexOf("\n", i + 2);
        i = nl === -1 ? n : nl + 1;
        continue;
      }
      if (next === 42) {
        const end = source.indexOf("*/", i + 2);
        i = end === -1 ? n : end + 2;
        continue;
      }
    }
    if (code === 34 || code === 39) {
      const quote = code;
      let value = "";
      let start = i + 1;
      i = start;
      while (i < n && source.charCodeAt(i) !== quote) {
        if (source.charCodeAt(i) === 92 && i + 1 < n) {
          value += source.slice(start, i) + (source[i + 1] ?? "");
          i += 2;
          start = i;
        } else {
          i++;
        }
      }
      value += source.slice(start, i);
      i++;
      tokens.push({ kind: "string", value });
      continue;
    }
    if (code === 96) {
      let value = "";
      let start = i + 1;
      let hasExpr = false;
      i = start;
      while (i < n && source.charCodeAt(i) !== 96) {
        const c = source.charCodeAt(i);
        if (c === 92 && i + 1 < n) {
          value += source.slice(start, i) + (source[i + 1] ?? "");
          i += 2;
          start = i;
        } else if (c === 36 && source.charCodeAt(i + 1) === 123) {
          hasExpr = true;
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            const inner = source.charCodeAt(i);
            if (inner === 123) depth++;
            else if (inner === 125) depth--;
            i++;
          }
          start = i;
        } else {
          i++;
        }
      }
      if (!hasExpr) value += source.slice(start, i);
      i++;
      if (!hasExpr) tokens.push({ kind: "string", value });
      else tokens.push({ kind: "punct", value: "`" });
      continue;
    }
    if (isIdentStart(code)) {
      let end = i + 1;
      while (end < n && isIdentContinue(source.charCodeAt(end))) end++;
      tokens.push({ kind: "ident", value: source.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ kind: "punct", value: source[i] ?? "" });
    i++;
  }
  return tokens;
}

function isIdent(t: Token | undefined, value?: string): boolean {
  return t?.kind === "ident" && (value === undefined || t.value === value);
}

function isPunct(t: Token | undefined, value: string): boolean {
  return t?.kind === "punct" && t.value === value;
}

function isImportMetaProp(tokens: readonly Token[], index: number, prop: string): number {
  if (
    isIdent(tokens[index], "import") &&
    isPunct(tokens[index + 1], ".") &&
    isIdent(tokens[index + 2], "meta") &&
    isPunct(tokens[index + 3], ".") &&
    isIdent(tokens[index + 4], prop)
  ) {
    return index + 5;
  }
  return -1;
}

/**
 * Statically scan `content` and return existing repository paths outside
 * `pkgDir` referenced via imports, `new URL(..., import.meta.url)`, or
 * `resolve`/`join` calls rooted at `import.meta.dirname` or the repo root.
 */
export function findCrossPackageReads(
  content: string,
  fileRel: string,
  pkgDir: string,
): CrossPackageRead[] {
  if (!content.includes("..")) return [];
  const fileAbs = resolve(root, fileRel);
  const fileDir = dirname(fileAbs);
  const pkgPrefix = `${toPosix(pkgDir).replace(/\/+$/, "")}/`;
  const tokens = tokenize(content);
  const bindings = new Map<string, string>();
  const found = new Map<string, CrossPackageRead>();

  const record = (absTarget: string) => {
    const target = resolveExistingTarget(absTarget);
    if (!target) return;
    if (target.path === pkgDir || target.path.startsWith(pkgPrefix)) return;
    found.set(`${target.isDirectory ? "d:" : "f:"}${target.path}`, {
      file: fileRel,
      target: target.path,
      isDirectory: target.isDirectory,
    });
  };

  const evalPathExpr = (start: number): { readonly path: string; readonly next: number } | null => {
    const metaEnd = isImportMetaProp(tokens, start, "dirname");
    if (metaEnd !== -1) return { path: fileDir, next: metaEnd };
    const first = tokens[start];
    if (isIdent(first, "__dirname")) return { path: fileDir, next: start + 1 };
    if (first?.kind === "ident" && bindings.has(first.value)) {
      const bound = bindings.get(first.value);
      if (bound) return { path: bound, next: start + 1 };
    }
    // new URL("...", import.meta.url)
    if (
      isIdent(first, "new") &&
      isIdent(tokens[start + 1], "URL") &&
      isPunct(tokens[start + 2], "(") &&
      tokens[start + 3]?.kind === "string" &&
      isPunct(tokens[start + 4], ",")
    ) {
      const urlEnd = isImportMetaProp(tokens, start + 5, "url");
      if (urlEnd !== -1 && isPunct(tokens[urlEnd], ")")) {
        const rel = tokens[start + 3]?.value ?? "";
        return { path: resolve(fileDir, rel), next: urlEnd + 1 };
      }
    }
    // fileURLToPath(<expr>)
    if (isIdent(first, "fileURLToPath") && isPunct(tokens[start + 1], "(")) {
      const inner = evalPathExpr(start + 2);
      if (inner && isPunct(tokens[inner.next], ")")) {
        return { path: inner.path, next: inner.next + 1 };
      }
    }
    // resolve(...) / join(...) or path.resolve(...) / path.join(...)
    let fnIndex = start;
    if (
      first?.kind === "ident" &&
      isPunct(tokens[start + 1], ".") &&
      (isIdent(tokens[start + 2], "resolve") || isIdent(tokens[start + 2], "join"))
    ) {
      fnIndex = start + 2;
    }
    if (
      (isIdent(tokens[fnIndex], "resolve") || isIdent(tokens[fnIndex], "join")) &&
      isPunct(tokens[fnIndex + 1], "(")
    ) {
      const base = evalPathExpr(fnIndex + 2);
      if (!base) return null;
      let cursor = base.next;
      const literals: string[] = [];
      while (isPunct(tokens[cursor], ",")) {
        cursor++;
        if (isPunct(tokens[cursor], ")")) break;
        const arg = tokens[cursor];
        if (arg?.kind === "string") {
          literals.push(arg.value);
          cursor++;
        } else {
          // Skip to matching ')' so the outer loop continues cleanly.
          let depth = 1;
          while (cursor < tokens.length && depth > 0) {
            if (isPunct(tokens[cursor], "(")) depth++;
            else if (isPunct(tokens[cursor], ")")) depth--;
            if (depth > 0) cursor++;
          }
          break;
        }
      }
      if (literals.length === 0 || !isPunct(tokens[cursor], ")")) return null;
      return { path: resolve(base.path, ...literals), next: cursor + 1 };
    }
    return null;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    // Variable binding: const/let/var x = <pathExpr>
    if (
      (isIdent(t, "const") || isIdent(t, "let") || isIdent(t, "var")) &&
      tokens[i + 1]?.kind === "ident" &&
      isPunct(tokens[i + 2], "=")
    ) {
      const evaluated = evalPathExpr(i + 3);
      if (evaluated) {
        bindings.set(tokens[i + 1]?.value ?? "", evaluated.path);
        record(evaluated.path);
        i = evaluated.next - 1;
        continue;
      }
    }
    // Static ES import/export ... from ".."
    if (
      isIdent(t, "from") &&
      tokens[i + 1]?.kind === "string" &&
      (tokens[i + 1]?.value ?? "").startsWith("..")
    ) {
      record(resolve(fileDir, tokens[i + 1]?.value ?? ""));
      i++;
      continue;
    }
    // Dynamic import("..")
    if (
      isIdent(t, "import") &&
      isPunct(tokens[i + 1], "(") &&
      tokens[i + 2]?.kind === "string" &&
      (tokens[i + 2]?.value ?? "").startsWith("..")
    ) {
      record(resolve(fileDir, tokens[i + 2]?.value ?? ""));
      i += 2;
      continue;
    }
    // Standalone resolve(...), join(...), new URL(..., import.meta.url)
    const evaluated = evalPathExpr(i);
    if (evaluated) {
      record(evaluated.path);
      i = evaluated.next - 1;
    }
  }

  return [...found.values()].sort((a, b) => a.target.localeCompare(b.target));
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "coverage") {
      continue;
    }
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (SOURCE_EXTENSIONS.test(entry.name)) out.push(full);
  }
  return out;
}

function resolvedInputsByPackage(
  dryRun: DryRunOutput,
  taskName: string,
): Map<string, { readonly directory: string; readonly inputs: ReadonlySet<string> }> {
  const globalFiles = Object.keys(dryRun.globalCacheInputs?.files ?? {});
  const byId = new Map(dryRun.tasks.map((task) => [task.taskId, task]));
  const result = new Map<
    string,
    { readonly directory: string; readonly inputs: ReadonlySet<string> }
  >();

  for (const task of dryRun.tasks) {
    if (task.task !== taskName) continue;
    const inputs = new Set<string>(globalFiles);
    const addTaskInputs = (current: DryRunTask) => {
      for (const rel of Object.keys(current.inputs)) {
        inputs.add(posix.normalize(posix.join(current.directory, rel)));
      }
    };
    addTaskInputs(task);
    const seen = new Set<string>([task.taskId]);
    const queue = [...task.dependencies];
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      if (seen.has(id)) continue;
      seen.add(id);
      const dep = byId.get(id);
      if (!dep) throw new Error(`Turbo dry run missing dependency ${id}`);
      addTaskInputs(dep);
      queue.push(...dep.dependencies);
    }
    result.set(task.package, { directory: task.directory, inputs });
  }
  return result;
}

function missingInputs(
  reads: readonly CrossPackageRead[],
  declared: ReadonlySet<string>,
): string[] {
  const missing: string[] = [];
  for (const read of reads) {
    if (read.isDirectory) {
      const prefix = `${read.target}/`;
      const hasAny = [...declared].some((path) => path.startsWith(prefix));
      if (!hasAny) missing.push(`${read.file} -> ${read.target}/`);
    } else if (!declared.has(read.target)) {
      missing.push(`${read.file} -> ${read.target}`);
    }
  }
  return missing;
}

describe("findCrossPackageReads", () => {
  it("detects cross-package reads via resolve(root, ...), join(root, ...), new URL, and imports", () => {
    const snippet = [
      'import { CI_FREE } from "../../../packages/cli/src/ci-capacity.js";',
      'const root = resolve(import.meta.dirname, "../../..");',
      'const a = readFile(resolve(root, "apps/api/src/ci/artifacts/runtime-token.ts"), "utf8");',
      'const b = unstable_getMiniflareWorkerOptions(join(root, "apps/api/wrangler.jsonc"));',
      'const c = readFileSync(fileURLToPath(new URL("../../../pnpm-lock.yaml", import.meta.url)), "utf8");',
      'const d = resolve(import.meta.dirname, "../../../apps/api/migrations");',
    ].join("\n");

    const reads = findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci");
    expect(reads).toEqual([
      {
        file: "tools/ci/test/synthetic.test.ts",
        target: "apps/api/migrations",
        isDirectory: true,
      },
      {
        file: "tools/ci/test/synthetic.test.ts",
        target: "apps/api/src/ci/artifacts/runtime-token.ts",
        isDirectory: false,
      },
      {
        file: "tools/ci/test/synthetic.test.ts",
        target: "apps/api/wrangler.jsonc",
        isDirectory: false,
      },
      {
        file: "tools/ci/test/synthetic.test.ts",
        target: "packages/cli/src/ci-capacity.ts",
        isDirectory: false,
      },
      {
        file: "tools/ci/test/synthetic.test.ts",
        target: "pnpm-lock.yaml",
        isDirectory: false,
      },
    ]);
    expect(missingInputs(reads, new Set(["pnpm-lock.yaml"]))).toEqual([
      "tools/ci/test/synthetic.test.ts -> apps/api/migrations/",
      "tools/ci/test/synthetic.test.ts -> apps/api/src/ci/artifacts/runtime-token.ts",
      "tools/ci/test/synthetic.test.ts -> apps/api/wrangler.jsonc",
      "tools/ci/test/synthetic.test.ts -> packages/cli/src/ci-capacity.ts",
    ]);
  });

  it("ignores in-package reads, comments, and string-literal import examples inside writeFile", () => {
    const snippet = [
      '// resolve(root, "apps/api/wrangler.jsonc")',
      'const root = resolve(import.meta.dirname, "../../..");',
      'const local = resolve(root, "tools/ci/runner/runner.test.ts");',
      "writeFile(path, 'export { handlers } from \"../../../apps/api/src/ops/handlers.js\";\\n');",
    ].join("\n");
    expect(findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci")).toEqual(
      [],
    );
  });
});

describe("Turbo task inputs cover every cross-package test read", () => {
  let testInputs: Map<string, { readonly directory: string; readonly inputs: ReadonlySet<string> }>;
  let coverageInputs: Map<
    string,
    { readonly directory: string; readonly inputs: ReadonlySet<string> }
  >;

  beforeAll(async () => {
    const [testDry, coverageDry] = await Promise.all([
      run("pnpm", ["turbo", "run", "test", "--dry=json"], {
        cwd: root,
        maxBuffer: 64 * 1024 * 1024,
      }),
      run("pnpm", ["turbo", "run", "test:coverage", "--dry=json"], {
        cwd: root,
        maxBuffer: 64 * 1024 * 1024,
      }),
    ]);
    testInputs = resolvedInputsByPackage(JSON.parse(testDry.stdout) as DryRunOutput, "test");
    coverageInputs = resolvedInputsByPackage(
      JSON.parse(coverageDry.stdout) as DryRunOutput,
      "test:coverage",
    );
  }, 30_000);

  it("declares every cross-package read in both test and test:coverage inputs", {
    timeout: 30_000,
  }, () => {
    const undeclared: string[] = [];
    for (const [pkg, { directory, inputs }] of coverageInputs) {
      const testDir = resolve(root, directory, "test");
      const files = walkFiles(testDir);
      const reads = files.flatMap((file) => {
        const rel = repoRelative(file);
        if (!rel) return [];
        return findCrossPackageReads(readFileSync(file, "utf8"), rel, directory);
      });
      for (const gap of missingInputs(reads, inputs)) {
        undeclared.push(`[${pkg}#test:coverage] ${gap}`);
      }
      const plain = testInputs.get(pkg);
      if (plain) {
        for (const gap of missingInputs(reads, plain.inputs)) {
          undeclared.push(`[${pkg}#test] ${gap}`);
        }
      }
    }
    expect(undeclared).toEqual([]);
  });

  it("includes the pinned git build scripts in API and git-core test and coverage inputs", () => {
    for (const pkg of ["@fyrden/api", "@fyrden/git-core"]) {
      for (const file of ["tools/ci/interop/build-git.sh", "tools/ci/interop/git-versions.txt"]) {
        expect(testInputs.get(pkg)?.inputs.has(file), `${pkg}#test -> ${file}`).toBe(true);
        expect(coverageInputs.get(pkg)?.inputs.has(file), `${pkg}#test:coverage -> ${file}`).toBe(
          true,
        );
      }
    }
  });
});
