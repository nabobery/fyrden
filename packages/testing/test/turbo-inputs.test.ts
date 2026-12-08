import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  type BindingName,
  type BindingPattern,
  isBinaryExpression,
  isBlock,
  isBreakStatement,
  isCallExpression,
  isContinueStatement,
  isDefaultClause,
  isExportDeclaration,
  isForInStatement,
  isForOfStatement,
  isForStatement,
  isIdentifier,
  isIfStatement,
  isImportDeclaration,
  isMetaProperty,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isOmittedExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isReturnStatement,
  isStringLiteral,
  isSwitchStatement,
  isThrowStatement,
  isTryStatement,
  isVariableDeclaration,
  isVariableDeclarationList,
  isWhileStatement,
  type Node,
  NodeFlags,
  type SwitchStatement,
  SyntaxKind,
  type TryStatement,
} from "typescript/unstable/ast";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSourceParser, type ParsedSource, withoutTypeWrappers } from "../src/js-scan.js";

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

interface CrossPackageRead {
  readonly file: string;
  readonly target: string;
  readonly isDirectory: boolean;
}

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

const PATH_CALLS = new Set(["resolve", "join"]);

const FUNCTION_SCOPES = new Set<SyntaxKind>([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.Constructor,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
  SyntaxKind.ClassStaticBlockDeclaration,
  SyntaxKind.ModuleBlock,
]);

const BLOCK_SCOPES = new Set<SyntaxKind>([
  SyntaxKind.Block,
  SyntaxKind.CatchClause,
  SyntaxKind.CaseBlock,
]);

interface Scope {
  readonly paths: Map<string, string | null>;
  readonly hoistsVar: boolean;
}

type VarPaths = ReadonlyMap<string, string | null>;

function literalText(node: Node | undefined): string | null {
  const literal = node === undefined ? undefined : withoutTypeWrappers(node);
  return literal !== undefined &&
    (isStringLiteral(literal) || isNoSubstitutionTemplateLiteral(literal))
    ? literal.text
    : null;
}

function isImportMeta(node: Node, property: string): boolean {
  return (
    isPropertyAccessExpression(node) &&
    node.name.text === property &&
    isMetaProperty(node.expression) &&
    node.expression.keywordToken === SyntaxKind.ImportKeyword &&
    node.expression.name.text === "meta"
  );
}

function endsAbruptly(statements: readonly Node[]): boolean {
  const last = statements.at(-1);
  if (last === undefined) return false;
  if (isBlock(last)) return endsAbruptly(last.statements);
  return (
    isBreakStatement(last) ||
    isContinueStatement(last) ||
    isReturnStatement(last) ||
    isThrowStatement(last)
  );
}

function bindingNames(name: BindingName | undefined): string[] {
  if (name === undefined) return [];
  if (isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) =>
    isOmittedExpression(element) ? [] : bindingNames(element.name),
  );
}

function crossPackageReads(source: ParsedSource, pkgDir: string): CrossPackageRead[] {
  const fileDir = dirname(resolve(root, source.path));
  const pkgPrefix = `${toPosix(pkgDir).replace(/\/+$/, "")}/`;
  const moduleScope: Scope = { paths: new Map(), hoistsVar: true };
  const scopes: Scope[] = [moduleScope];
  const found = new Map<string, CrossPackageRead>();

  const boundPath = (name: string): string | null => {
    for (let k = scopes.length - 1; k >= 0; k--) {
      const path = scopes[k]?.paths.get(name);
      if (path !== undefined) return path;
    }
    return null;
  };

  const bindPattern = (pattern: BindingPattern, scope: Scope) => {
    for (const element of pattern.elements) {
      if (isOmittedExpression(element)) continue;
      if (element.propertyName) visit(element.propertyName);
      if (element.initializer) visit(element.initializer);
      if (element.name === undefined) continue;
      if (isIdentifier(element.name)) scope.paths.set(element.name.text, null);
      else bindPattern(element.name, scope);
    }
  };

  const bind = (
    name: BindingName | undefined,
    path: string | null,
    hoisted: boolean,
    assigned: boolean,
  ) => {
    const scope = hoisted ? scopes.findLast(({ hoistsVar }) => hoistsVar) : scopes.at(-1);
    if (name === undefined || scope === undefined) return;
    if (isIdentifier(name)) {
      const redeclared = hoisted && !assigned && scope.paths.has(name.text);
      if (!redeclared) scope.paths.set(name.text, path);
      return;
    }
    if (!hoisted) for (const bound of bindingNames(name)) scope.paths.set(bound, null);
    bindPattern(name, scope);
  };

  /**
   * A loop body may run zero times, so a `var` its target or body binds keeps
   * the path it held before the loop.
   */
  const keepingIncomingVarPaths = (visitLoop: () => void) => {
    const scope = varScope();
    const incoming = [...scope.paths].filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    visitLoop();
    for (const [name, path] of incoming) scope.paths.set(name, path);
  };

  const varScope = (): Scope => scopes.findLast(({ hoistsVar }) => hoistsVar) ?? moduleScope;

  const setVarPaths = (paths: VarPaths) => {
    const scope = varScope();
    scope.paths.clear();
    for (const [name, path] of paths) scope.paths.set(name, path);
  };

  /**
   * The var paths after any of `exits`. A path any exit may leave counts, so a
   * var keeps a path when some exit leaves it. When exits leave different
   * paths, `onConflict` keeps the latest exit's path or none.
   */
  const mergeVarPaths = (
    exits: readonly VarPaths[],
    onConflict: "latest" | "unknown",
  ): VarPaths => {
    const merged = new Map<string, string | null>();
    for (const name of new Set(exits.flatMap((exit) => [...exit.keys()]))) {
      const paths = exits.flatMap((exit) => {
        const path = exit.get(name);
        return typeof path === "string" ? [path] : [];
      });
      const agreed = new Set(paths).size === 1;
      merged.set(name, agreed || onConflict === "latest" ? (paths.at(-1) ?? null) : null);
    }
    return merged;
  };

  const visitFrom = (entry: VarPaths, node: Node | undefined): VarPaths => {
    setVarPaths(entry);
    if (node) visit(node);
    return new Map(varScope().paths);
  };

  /** Visits each branch from the var paths that reach the branching statement. */
  const visitExclusiveBranches = (branches: readonly (Node | undefined)[]) => {
    const incoming = new Map(varScope().paths);
    setVarPaths(
      mergeVarPaths(
        branches.map((branch) => visitFrom(incoming, branch)),
        "unknown",
      ),
    );
  };

  /**
   * A switch enters a clause directly or by falling through the clause before
   * it, unless that clause ends in break, continue, return or throw, and skips
   * every clause when none matches and there is no default.
   * Different paths resolve to the one the later code binds.
   */
  const visitSwitch = (node: SwitchStatement) => {
    visit(node.expression);
    const incoming = new Map(varScope().paths);
    const exits: VarPaths[] = [];
    scopes.push({ paths: new Map(), hoistsVar: false });
    let fallsThrough = false;
    for (const clause of node.caseBlock.clauses) {
      const entries = fallsThrough ? [incoming, ...exits.slice(-1)] : [incoming];
      exits.push(visitFrom(mergeVarPaths(entries, "latest"), clause));
      fallsThrough = !endsAbruptly(clause.statements);
    }
    scopes.pop();
    const matchesEveryValue = node.caseBlock.clauses.some(isDefaultClause);
    setVarPaths(mergeVarPaths(matchesEveryValue ? exits : [incoming, ...exits], "latest"));
  };

  /**
   * A try block may throw before any statement, so its catch starts from the
   * paths before or after it. Code after a try without a catch runs only when
   * the try block completes. Different paths resolve to the one the later code
   * binds.
   */
  const visitTry = (node: TryStatement) => {
    const incoming = new Map(varScope().paths);
    const tried = visitFrom(incoming, node.tryBlock);
    if (node.catchClause) {
      const caught = visitFrom(mergeVarPaths([incoming, tried], "latest"), node.catchClause);
      setVarPaths(mergeVarPaths([tried, caught], "latest"));
    }
    if (node.finallyBlock) visit(node.finallyBlock);
  };

  const record = (absTarget: string) => {
    const target = resolveExistingTarget(absTarget);
    if (!target) return;
    if (target.path === pkgDir || target.path.startsWith(pkgPrefix)) return;
    found.set(`${target.isDirectory ? "d:" : "f:"}${target.path}`, {
      file: source.path,
      target: target.path,
      isDirectory: target.isDirectory,
    });
  };

  const evalPath = (expression: Node): string | null => {
    const node = withoutTypeWrappers(expression);
    if (isImportMeta(node, "dirname")) return fileDir;
    if (isIdentifier(node)) return node.text === "__dirname" ? fileDir : boundPath(node.text);
    if (isNewExpression(node)) {
      const [relative, base] = node.arguments ?? [];
      const url = isIdentifier(node.expression) && node.expression.text === "URL";
      const rel = literalText(relative);
      return url && rel !== null && base !== undefined && isImportMeta(base, "url")
        ? resolve(fileDir, rel)
        : null;
    }
    if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.PlusToken) {
      const path = evalPath(node.left);
      const suffix = literalText(node.right);
      return path === null || suffix === null ? null : path + suffix;
    }
    if (!isCallExpression(node)) return null;
    const callee = node.expression;
    const name = isIdentifier(callee)
      ? callee.text
      : isPropertyAccessExpression(callee)
        ? callee.name.text
        : null;
    const [first, ...rest] = node.arguments;
    if (name === "fileURLToPath" && isIdentifier(callee) && first !== undefined) {
      return evalPath(first);
    }
    if (name === null || !PATH_CALLS.has(name) || first === undefined) return null;
    const base = evalPath(first);
    if (base === null) return null;
    const segments: string[] = [];
    for (const arg of rest) {
      const segment = literalText(arg);
      if (segment === null) break;
      segments.push(segment);
    }
    if (segments.length === 0) return null;
    return name === "join" ? join(base, ...segments) : resolve(base, ...segments);
  };

  const recordRelativeModule = (specifier: Node | undefined) => {
    const module = literalText(specifier);
    if (module?.startsWith("..")) record(resolve(fileDir, module));
  };

  const visit = (node: Node): void => {
    if (isVariableDeclarationList(node)) {
      const hoisted = (node.flags & NodeFlags.BlockScoped) === 0;
      for (const declaration of node.declarations) {
        const path = declaration.initializer ? evalPath(declaration.initializer) : null;
        if (path !== null) record(path);
        else if (declaration.initializer) visit(declaration.initializer);
        const loopTarget =
          (isForOfStatement(node.parent) || isForInStatement(node.parent)) &&
          node.parent.initializer === node;
        bind(declaration.name, path, hoisted, declaration.initializer !== undefined || loopTarget);
      }
      return;
    }
    if (isParameterDeclaration(node) || isVariableDeclaration(node)) {
      if (node.initializer) visit(node.initializer);
      bind(node.name, null, false, true);
      return;
    }
    if (isImportDeclaration(node) || isExportDeclaration(node)) {
      recordRelativeModule(node.moduleSpecifier);
      return;
    }
    if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
      recordRelativeModule(node.arguments[0]);
    }
    if (isCallExpression(node) || isNewExpression(node) || isBinaryExpression(node)) {
      const path = evalPath(node);
      if (path !== null) {
        record(path);
        return;
      }
    }
    if (isIfStatement(node)) {
      visit(node.expression);
      visitExclusiveBranches([node.thenStatement, node.elseStatement]);
      return;
    }
    if (isSwitchStatement(node)) {
      visitSwitch(node);
      return;
    }
    if (isTryStatement(node)) {
      visitTry(node);
      return;
    }
    if (isForOfStatement(node) || isForInStatement(node)) {
      keepingIncomingVarPaths(() => {
        scopes.push({ paths: new Map(), hoistsVar: false });
        visit(node.expression);
        visit(node.initializer);
        visit(node.statement);
        scopes.pop();
      });
      return;
    }
    if (isForStatement(node)) {
      scopes.push({ paths: new Map(), hoistsVar: false });
      if (node.initializer) visit(node.initializer);
      keepingIncomingVarPaths(() => {
        if (node.condition) visit(node.condition);
        visit(node.statement);
        if (node.incrementor) visit(node.incrementor);
      });
      scopes.pop();
      return;
    }
    if (isWhileStatement(node)) {
      visit(node.expression);
      keepingIncomingVarPaths(() => visit(node.statement));
      return;
    }
    const opens = FUNCTION_SCOPES.has(node.kind) || BLOCK_SCOPES.has(node.kind);
    if (opens) scopes.push({ paths: new Map(), hoistsVar: FUNCTION_SCOPES.has(node.kind) });
    node.forEachChild(visit);
    if (opens) scopes.pop();
  };

  source.ast.forEachChild(visit);
  return [...found.values()].sort((a, b) => a.target.localeCompare(b.target));
}

/** Each dot of `..` raw or escaped as `literalText` decodes it, possibly split by a line continuation. */
const PARENT_DIRECTORY_SPELLING = /\.\.|\\(?:\.|x2[eE]|u002[eE]|u\{0*2[eE]\}|\r|\n|\u2028|\u2029)/;

function mayNameParentDirectory(text: string): boolean {
  return PARENT_DIRECTORY_SPELLING.test(text);
}

const parser = createSourceParser();
afterAll(() => parser.close());

function findCrossPackageReads(
  content: string,
  fileRel: string,
  pkgDir: string,
): CrossPackageRead[] {
  const [source] = parser.parse([{ path: fileRel, text: content }]);
  if (source === undefined) throw new Error(`no parse for ${fileRel}`);
  return crossPackageReads(source, pkgDir);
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

  it("reads past division and template expressions without mistaking them for regex literals", () => {
    const snippet = [
      'const n = 8 / readFileSync(join(import.meta.dirname, "../../../CONTRIBUTING.md")).length / 2;',
      'const m = metrics.if() / readFileSync(join(import.meta.dirname, "../../../SECURITY.md")).length;',
      'const o = { a: 1 } / readFileSync(join(import.meta.dirname, "../../../AGENTS.md")).length;',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "CONTRIBUTING.md", "SECURITY.md"]);
  });

  it("reads past a TSX generic signature that is not an element", () => {
    const snippet = [
      "type Fn = <T>(x: T) => T;",
      'const c = readFileSync(join(import.meta.dirname, "../../../CONTRIBUTING.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.tsx", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["CONTRIBUTING.md"]);
  });

  it("resolves a name to the declaration in scope where it is read", () => {
    const snippet = [
      'const root = resolve(import.meta.dirname, "../../..");',
      'function local() { const root = resolve(import.meta.dirname, ".."); return root; }',
      'const label = `%{(() => { const root = resolve(import.meta.dirname, "."); return root; })()}`;',
      'if (label) { const root = label; const shadowed = resolve(root, "SECURITY.md"); }',
      'const agents = resolve(root, "AGENTS.md");',
    ]
      .join("\n")
      .replaceAll("%{", "${");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md"]);
  });

  it("keeps a binding declared in a for-loop head inside the loop", () => {
    const snippet = [
      'const root = resolve(import.meta.dirname, "../../..");',
      'for (let root = "."; root.length < 2; root += ".") {}',
      'const agents = readFileSync(join(root, "AGENTS.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md"]);
  });

  it("keeps a var binding past the end of the block that declares it", () => {
    const snippet = [
      "if (ready) {",
      '  var root = resolve(import.meta.dirname, "../../..");',
      "}",
      'const agents = readFileSync(join(root, "AGENTS.md"));',
      "function local() {",
      '  if (ready) { var docs = resolve(import.meta.dirname, "../../../docs"); }',
      '  return readFileSync(join(docs, "testing.md"));',
      "}",
      'const contributing = readFileSync(join(docs, "../CONTRIBUTING.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "docs", "docs/testing.md"]);
  });

  it("reads inside destructuring defaults and keys, without binding a pattern to the whole path", () => {
    const snippet = [
      'const { fixture = readFileSync(join(import.meta.dirname, "../../../AGENTS.md")) } = options;',
      'const { [readFileSync(join(import.meta.dirname, "../../../SECURITY.md")).length]: k } = options;',
      'function f({ docs = resolve(import.meta.dirname, "../../../docs") }) { return docs; }',
      'const { length } = resolve(import.meta.dirname, "../../..");',
      'const contributing = readFileSync(join(length, "CONTRIBUTING.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "docs", "SECURITY.md"]);
  });

  it("reads a destructuring default with the pattern's own names already shadowing outer paths", () => {
    const snippet = [
      'const root = resolve(import.meta.dirname, "../../..");',
      '{ const { root, data = readFileSync(join(root, "AGENTS.md")) } = options; }',
      'function f({ root }, data = readFileSync(join(root, "SECURITY.md"))) {}',
      'var { root: base, more = readFileSync(join(base, "CONTRIBUTING.md")) } = options;',
      'const kept = readFileSync(join(root, "docs/testing.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["docs/testing.md"]);
  });

  it("reads each if branch with the bindings that reach it, and keeps a var path a branch may leave", () => {
    const snippet = [
      'var root = resolve(import.meta.dirname, "../../..");',
      'if (flag) { var root = scratch; } else { readFileSync(join(root, "AGENTS.md")); }',
      'readFileSync(join(root, "SECURITY.md"));',
      'if (flag) { var root = resolve(import.meta.dirname, "../../.."); }',
      'else { var root = resolve(import.meta.dirname, "../../.."); }',
      'readFileSync(join(root, "CONTRIBUTING.md"));',
      'if (a) {} else if (b) { var root = scratch; } else { readFileSync(join(root, "README.md")); }',
      'readFileSync(join(root, "docs/testing.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "CONTRIBUTING.md", "docs/testing.md", "README.md", "SECURITY.md"]);
  });

  it("keeps a var path past an if without an else, or with an unknown value in one branch", () => {
    const snippet = [
      'var root = resolve(import.meta.dirname, "../../..");',
      "if (flag) { var root = scratch; }",
      'readFileSync(join(root, "AGENTS.md"));',
      'var base = resolve(import.meta.dirname, "../../..");',
      'if (flag) { var base = resolve(import.meta.dirname, "../../.."); } else { var base = scratch; }',
      'readFileSync(join(base, "SECURITY.md"));',
      "var lib = scratch;",
      'if (flag) var lib = resolve(import.meta.dirname, "../../..");',
      'readFileSync(join(lib, "CONTRIBUTING.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "CONTRIBUTING.md", "SECURITY.md"]);
  });

  it("drops a var path past an if whose branches leave no path or two different paths", () => {
    const snippet = [
      'var root = resolve(import.meta.dirname, "../../..");',
      "if (flag) { var root = scratch; } else { var root = other; }",
      'readFileSync(join(root, "AGENTS.md"));',
      'var lib = resolve(import.meta.dirname, "../../..");',
      'if (flag) { var lib = resolve(import.meta.dirname, "../../../packages/cli"); }',
      'readFileSync(join(lib, "package.json"));',
      'const outer = resolve(import.meta.dirname, "../../..");',
      "function local() {",
      "  if (flag) { var outer = scratch; }",
      '  return readFileSync(join(outer, "SECURITY.md"));',
      "}",
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["packages/cli"]);
  });

  it("keeps a var path past a switch case or try block that may not run, but not past a default or a try without a catch", () => {
    const snippet = [
      'var root = resolve(import.meta.dirname, "../../..");',
      "switch (k) {",
      "  case 1: var root = scratch; break;",
      '  case 2: readFileSync(join(root, "SECURITY.md"));',
      "}",
      'readFileSync(join(root, "AGENTS.md"));',
      'var base = resolve(import.meta.dirname, "../../..");',
      'try { var base = scratch; } catch { readFileSync(join(base, "CONTRIBUTING.md")); }',
      'readFileSync(join(base, "README.md"));',
      'var lib = resolve(import.meta.dirname, "../../..");',
      "switch (k) { default: var lib = scratch; }",
      'readFileSync(join(lib, "LICENSE"));',
      'var once = resolve(import.meta.dirname, "../../..");',
      "try { var once = scratch; } finally {}",
      'readFileSync(join(once, "CODE_OF_CONDUCT.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "CONTRIBUTING.md", "README.md", "SECURITY.md"]);
  });

  it("keeps the later of two var paths past a switch case or try block", () => {
    const snippet = [
      'var root = resolve(import.meta.dirname, "../../..");',
      'switch (k) { case 1: var root = resolve(import.meta.dirname, "../../../packages/cli"); }',
      'readFileSync(join(root, "package.json"));',
      'var base = resolve(import.meta.dirname, "../../..");',
      "switch (k) {",
      '  case 1: var base = resolve(import.meta.dirname, "../../../packages/cli");',
      '  case 2: readFileSync(join(base, "tsconfig.json"));',
      "}",
      'var lib = resolve(import.meta.dirname, "../../..");',
      'try { var lib = resolve(import.meta.dirname, "../../../packages/cli"); }',
      'catch { readFileSync(join(lib, "vitest.config.ts")); }',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual([
      "packages/cli",
      "packages/cli/package.json",
      "packages/cli/tsconfig.json",
      "packages/cli/vitest.config.ts",
    ]);
  });

  it("enters a switch clause directly after a clause that ends in break, continue, return or throw", () => {
    const snippet = [
      'var base = resolve(import.meta.dirname, "../../..");',
      "switch (k) {",
      '  case 1: var base = resolve(import.meta.dirname, "../../../packages/cli"); break;',
      '  case 2: readFileSync(join(base, "package.json"));',
      "}",
      'var lib = resolve(import.meta.dirname, "../../..");',
      "for (const k of ks) {",
      "  switch (k) {",
      '    case 1: { var lib = resolve(import.meta.dirname, "../../../packages/sdk"); continue; }',
      '    case 2: readFileSync(join(lib, "package.json"));',
      "  }",
      "}",
      "function local(k) {",
      '  var own = resolve(import.meta.dirname, "../../..");',
      "  switch (k) {",
      '    case 1: var own = resolve(import.meta.dirname, "../../../packages/domain"); return;',
      '    case 2: var own = resolve(import.meta.dirname, "../../../packages/git-core"); throw k;',
      '    default: readFileSync(join(own, "package.json"));',
      "  }",
      "}",
      'var docs = resolve(import.meta.dirname, "../../..");',
      "switch (k) {",
      '  case 1: var docs = resolve(import.meta.dirname, "../../../packages/cli");',
      '  case 2: readFileSync(join(docs, "turbo.json"));',
      "}",
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual([
      "package.json",
      "packages/cli",
      "packages/cli/turbo.json",
      "packages/domain",
      "packages/git-core",
      "packages/sdk",
    ]);
  });

  it("drops a var path a for-of or for-in loop reassigns", () => {
    const snippet = [
      'var root = resolve(import.meta.dirname, "../../..");',
      'for (var root of [scratch]) readFileSync(join(root, "AGENTS.md"));',
      'var docs = resolve(import.meta.dirname, "../../../docs");',
      'for (var docs in table) readFileSync(join(docs, "testing.md"));',
      'var base = resolve(import.meta.dirname, "../../..");',
      'for (var base of [readFileSync(join(base, "SECURITY.md"))]) {}',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["docs", "SECURITY.md"]);
  });

  it("keeps a var path past a for-of or for-in loop that may run zero times", () => {
    const snippet = [
      'var root = resolve(import.meta.dirname, "../../..");',
      "for (var root of []) {}",
      'readFileSync(join(root, "SECURITY.md"));',
      'var base = resolve(import.meta.dirname, "../../..");',
      "for (var base in {}) {}",
      'readFileSync(join(base, "AGENTS.md"));',
      'var lib = resolve(import.meta.dirname, "../../..");',
      "for (var [lib] of []) {}",
      'readFileSync(join(lib, "CONTRIBUTING.md"));',
      "function local() {",
      "  for (var root of []) {}",
      '  return readFileSync(join(root, "README.md"));',
      "}",
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "CONTRIBUTING.md", "SECURITY.md"]);
  });

  it("keeps a var path past a loop body that may not run, but not past a do-while body or a for initializer", () => {
    const snippet = [
      'var root = resolve(import.meta.dirname, "../../..");',
      "for (const item of []) { var root = scratch; }",
      'readFileSync(join(root, "AGENTS.md"));',
      'var base = resolve(import.meta.dirname, "../../..");',
      "for (const key in {}) { var base = scratch; }",
      'readFileSync(join(base, "SECURITY.md"));',
      'var lib = resolve(import.meta.dirname, "../../..");',
      "for (let i = 0; i < 0; i++) { var lib = scratch; }",
      'readFileSync(join(lib, "CONTRIBUTING.md"));',
      'var docs = resolve(import.meta.dirname, "../../..");',
      "while (flag) { var docs = scratch; }",
      'readFileSync(join(docs, "README.md"));',
      'var once = resolve(import.meta.dirname, "../../..");',
      "do { var once = scratch; } while (flag);",
      'readFileSync(join(once, "LICENSE"));',
      'var head = resolve(import.meta.dirname, "../../..");',
      "for (var head = scratch; flag; ) {}",
      'readFileSync(join(head, "CODE_OF_CONDUCT.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "CONTRIBUTING.md", "README.md", "SECURITY.md"]);
  });

  it("reads a for incrementor with the var paths its body binds", () => {
    const snippet = [
      'for (let i = 0; i < 1; i++, readFileSync(join(base, "AGENTS.md"))) {',
      '  var base = resolve(import.meta.dirname, "../../..");',
      "}",
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md"]);
  });

  it("reads through type-only wrappers around a path or its parts", () => {
    const snippet = [
      'const a = resolve(import.meta.dirname, "../../..") satisfies string;',
      'readFileSync(join(a, "SECURITY.md"));',
      'const b = resolve(import.meta.dirname, "../../..") as string;',
      'readFileSync(join(b, "AGENTS.md"));',
      'const c = <string>resolve(import.meta.dirname, "../../..");',
      'readFileSync(join(c, "CONTRIBUTING.md"));',
      'const d = (resolve(import.meta.dirname, "../../..")) as unknown as string;',
      'readFileSync(join(d!, "README.md"));',
      'readFileSync(join(import.meta.dirname!, "../../../docs/testing.md" as const));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "CONTRIBUTING.md", "docs/testing.md", "README.md", "SECURITY.md"]);
  });

  it("keeps a var binding through a redeclaration without an initializer", () => {
    const snippet = [
      'var root = resolve(import.meta.dirname, "../../..");',
      "var root;",
      'const agents = readFileSync(join(root, "AGENTS.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md"]);
  });

  it("applies Node's join rule to join and its resolve rule to resolve", () => {
    const snippet = [
      'readFileSync(join(import.meta.dirname, "../../../", "/AGENTS.md"));',
      'readFileSync(path.join(import.meta.dirname, "../../..", "/docs", "testing.md"));',
      'readFileSync(resolve(import.meta.dirname, "../../..", "/SECURITY.md"));',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "docs/testing.md"]);
  });

  it("reads a path with a string suffix added by +", () => {
    const snippet = [
      'const base = resolve(import.meta.dirname, "../../..") + "/";',
      'readFileSync(join(base, "AGENTS.md"));',
      'readFileSync(resolve(import.meta.dirname, "../../..") + "/SECURITY.md");',
      'const docs = (resolve(import.meta.dirname, "../../../docs") + "/") + "testing.md";',
      'readFileSync(join(import.meta.dirname, "../../..") + suffix);',
    ].join("\n");
    expect(
      findCrossPackageReads(snippet, "tools/ci/test/synthetic.test.ts", "tools/ci").map(
        ({ target }) => target,
      ),
    ).toEqual(["AGENTS.md", "docs/testing.md", "SECURITY.md"]);
  });

  it("admits every spelling of .. that the evaluator decodes to the repository scan", () => {
    for (const text of [
      "../x",
      "\\x2e\\x2E/",
      "\\u002e\\u002E/",
      "\\u{2e}\\u{002E}/",
      "\\.\\./",
      ".\\\n./",
      ".\\\r\n./",
    ]) {
      expect(mayNameParentDirectory(text), text).toBe(true);
    }
    expect(mayNameParentDirectory('import { x } from "./x.js";\nconst y = 1.5;')).toBe(false);
    expect(
      findCrossPackageReads(
        "new URL(`\\x2e\\x2e/\\u002e\\u{2E}/\\.\\./AGENTS.md`, import.meta.url);",
        "tools/ci/test/synthetic.test.ts",
        "tools/ci",
      ).map(({ target }) => target),
    ).toEqual(["AGENTS.md"]);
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

  // The test parses every test tree; see the hygiene guards' setup limit.
  it("declares every cross-package read in both test and test:coverage inputs", {
    timeout: 120_000,
  }, () => {
    const undeclared: string[] = [];
    for (const [pkg, { directory, inputs }] of coverageInputs) {
      const testDir = resolve(root, directory, "test");
      const sources = walkFiles(testDir).flatMap((file) => {
        const path = repoRelative(file);
        const text = readFileSync(file, "utf8");
        return path && mayNameParentDirectory(text) ? [{ path, text }] : [];
      });
      const reads = parser.parse(sources).flatMap((source) => crossPackageReads(source, directory));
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
