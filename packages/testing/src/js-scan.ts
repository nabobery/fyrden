import { posix } from "node:path";
import {
  createScanner,
  getShebang,
  isAsExpression,
  isIdentifier,
  isJsxAttribute,
  isJsxClosingElement,
  isJsxNamespacedName,
  isJsxOpeningElement,
  isJsxSelfClosingElement,
  isNonNullExpression,
  isParenthesizedExpression,
  isSatisfiesExpression,
  isTypeAssertion,
  type Node,
  type SourceFile,
  type StringLiteralLikeNode,
  SyntaxKind,
  skipTrivia,
  tokenIsIdentifierOrKeyword,
} from "typescript/unstable/ast";
import type { FileSystem } from "typescript/unstable/fs";
import { API } from "typescript/unstable/sync";

export type JsToken =
  | { readonly kind: "ident"; readonly value: string; readonly start: number }
  | { readonly kind: "number"; readonly value: string; readonly start: number }
  | { readonly kind: "string"; readonly value: string; readonly start: number }
  | { readonly kind: "regex"; readonly value: string; readonly start: number }
  | { readonly kind: "punct"; readonly value: string; readonly start: number };

export interface CommentSpan {
  readonly kind: "line" | "block";
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export interface JsScan {
  readonly tokens: readonly JsToken[];
  readonly comments: readonly CommentSpan[];
}

export interface SourceText {
  /** Relative path; its extension selects the script kind (TS, TSX, JS, JSX). */
  readonly path: string;
  readonly text: string;
}

export interface ParsedSource extends SourceText {
  /** Positions in `ast` are `offset` code units past the same position in `text`. */
  readonly offset: number;
  readonly ast: SourceFile;
}

/**
 * Parses JS/TS sources with TypeScript's own parser, as ES modules. Each parser
 * runs its own tsgo process until `close` kills it. In typescript 7.0.2 the
 * sync `API` builds a `Client`, whose `SyncRpcChannel` spawns the process:
 * https://github.com/microsoft/typescript-go/blob/2bd066d87f5bafd315be9f40889d0a60b9e58e0b/_packages/native-preview/src/api/sync/api.ts#L139
 * https://github.com/microsoft/typescript-go/blob/2bd066d87f5bafd315be9f40889d0a60b9e58e0b/_packages/native-preview/src/api/sync/client.ts#L56
 * https://github.com/microsoft/typescript-go/blob/2bd066d87f5bafd315be9f40889d0a60b9e58e0b/_packages/native-preview/src/api/syncChannel.ts#L181
 */
export interface SourceParser {
  parse(sources: readonly SourceText[]): ParsedSource[];
  close(): void;
}

const VIRTUAL_ROOT = "/fyrden-source-parser";

/**
 * typescript 7.0.2's AST encoder panics when a literal's normalized value is
 * longer than its end offset, as `1e20` or `.5` at the start of a file is: the
 * string table slices back from the end by the value's length,
 * https://github.com/microsoft/typescript-go/blob/2bd066d87f5bafd315be9f40889d0a60b9e58e0b/internal/api/encoder/stringtable.go#L40-L41
 * (the 7.0.2 release commit). Leading spaces keep every end offset past any such value.
 */
const PARSE_OFFSET = 64;

/**
 * tsgo's scanner skips a shebang only at offset 0 and reports one anywhere else
 * as an error, so the shebang is blanked rather than shifted:
 * https://github.com/microsoft/typescript-go/blob/2bd066d87f5bafd315be9f40889d0a60b9e58e0b/internal/scanner/scanner.go#L897-L909
 */
function parserText(text: string): string {
  const shebang = getShebang(text)?.length ?? 0;
  return " ".repeat(PARSE_OFFSET + shebang) + text.slice(shebang);
}

const COMPILER_OPTIONS = {
  allowJs: true,
  jsx: "preserve",
  module: "esnext",
  moduleDetection: "force",
  target: "esnext",
  noEmit: true,
  noLib: true,
  noResolve: true,
  types: [],
};

export function createSourceParser(): SourceParser {
  const files = new Map<string, string>();
  // Every callback is a synchronous round trip to tsgo, which probes file and
  // directory existence about 14 times per parsed file even under noResolve.
  // Those probes stay on the real filesystem, where VIRTUAL_ROOT does not
  // exist; only reads come here, and null keeps every real file out.
  const fs: FileSystem = { readFile: (name) => files.get(name) ?? null };
  const api = new API({ cwd: VIRTUAL_ROOT, fs });
  let batch = 0;

  return {
    parse(sources) {
      if (sources.length === 0) return [];
      const dir = `${VIRTUAL_ROOT}/${batch++}`;
      const config = `${dir}/tsconfig.json`;
      const relativeNames = sources.map(({ path }, k) => `${k}/${posix.basename(path)}`);
      const names = relativeNames.map((name) => `${dir}/${name}`);
      for (const [k, { text }] of sources.entries()) files.set(names[k] ?? "", parserText(text));
      files.set(
        config,
        JSON.stringify({
          compilerOptions: COMPILER_OPTIONS,
          files: relativeNames,
        }),
      );
      try {
        using snapshot = api.updateSnapshot({ openProjects: [config] });
        const program = snapshot.getProject(config)?.program;
        return sources.map((source, k) => {
          const ast = program?.getSourceFile(names[k] ?? "");
          if (ast === undefined) throw new Error(`TypeScript did not parse ${source.path}`);
          return { ...source, offset: PARSE_OFFSET, ast };
        });
      } finally {
        files.clear();
        api.updateSnapshot({ closeProjects: [config] }).dispose();
      }
    },
    close() {
      api.close();
    },
  };
}

/**
 * Strips parentheses and the type-only wrappers `as`, `satisfies`, `!` and
 * `<T>`, none of which change the wrapped expression's runtime value.
 */
export function withoutTypeWrappers(node: Node): Node {
  let inner = node;
  while (
    isParenthesizedExpression(inner) ||
    isAsExpression(inner) ||
    isSatisfiesExpression(inner) ||
    isNonNullExpression(inner) ||
    isTypeAssertion(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

const OPAQUE_KINDS = new Set<SyntaxKind>([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.JsxText,
]);

const TRIVIA_KINDS = new Set<SyntaxKind>([
  SyntaxKind.WhitespaceTrivia,
  SyntaxKind.NewLineTrivia,
  SyntaxKind.ConflictMarkerTrivia,
]);

function isIntrinsicJsxTagName(node: Node): boolean {
  if (!isJsxNamespacedName(node) && !(isIdentifier(node) && /^[a-z]|-/.test(node.text))) {
    return false;
  }
  const element = node.parent;
  return (
    (isJsxOpeningElement(element) ||
      isJsxSelfClosingElement(element) ||
      isJsxClosingElement(element)) &&
    element.tagName === node
  );
}

function startOf(node: Node, text: string): number {
  return node.kind === SyntaxKind.JsxText ? node.pos : skipTrivia(text, node.pos);
}

function opaqueNodes(
  ast: SourceFile,
  text: string,
): { readonly node: Node; readonly start: number }[] {
  const found: { readonly node: Node; readonly start: number }[] = [];
  const addOpaque = (node: Node): void => {
    const start = startOf(node, text);
    if (start < node.end) found.push({ node, start });
  };
  const visit = (node: Node): void => {
    if (isJsxAttribute(node)) {
      addOpaque(node.name);
      if (node.initializer) visit(node.initializer);
    } else if (OPAQUE_KINDS.has(node.kind) || isIntrinsicJsxTagName(node)) addOpaque(node);
    else node.forEachChild(visit);
  };
  visit(ast);
  return found.sort((a, b) => a.start - b.start);
}

function isTerminatedTemplate(text: string, end: number): boolean {
  let backslashes = 0;
  while (text[end - 2 - backslashes] === "\\") backslashes++;
  return text[end - 1] === "`" && backslashes % 2 === 0;
}

/**
 * Lists a parsed source's code tokens and comments, with offsets into its
 * `text`. Punctuation yields one token per character, so `=>` is "=" then ">"
 * and `#x` is "#" then ident "x". A template literal with substitutions yields
 * "`" at its start and at its end if it has one, and "{" and "}" around each
 * substitution, instead of a string token. A JSX attribute name and an
 * intrinsic JSX tag name, such as `div`, `my-element` or `svg:rect`, yield no
 * token. A component or member tag name, such as `Panel` or `ui.panel`, and
 * every attribute value and expression container are scanned as code.
 */
export function scanSource({ ast, path, text: sourceText, offset }: ParsedSource): JsScan {
  const text = parserText(sourceText);
  const tokens: JsToken[] = [];
  const comments: CommentSpan[] = [];
  const scanner = createScanner(false, ast.languageVariant);
  const pushToken = (token: JsToken) => tokens.push({ ...token, start: token.start - offset });

  const scanCode = (from: number, to: number): void => {
    scanner.setText(text, from, to - from);
    for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
      if (TRIVIA_KINDS.has(kind)) continue;
      const start = scanner.getTokenStart();
      const value = text.slice(start, scanner.getTokenEnd());
      if (
        kind === SyntaxKind.SingleLineCommentTrivia ||
        kind === SyntaxKind.MultiLineCommentTrivia
      ) {
        const commentKind = kind === SyntaxKind.SingleLineCommentTrivia ? "line" : "block";
        comments.push({
          kind: commentKind,
          text: value,
          start: start - offset,
          end: start - offset + value.length,
        });
      } else if (kind === SyntaxKind.PrivateIdentifier) {
        pushToken({ kind: "punct", value: "#", start });
        pushToken({ kind: "ident", value: value.slice(1), start: start + 1 });
      } else if (tokenIsIdentifierOrKeyword(kind)) {
        pushToken({ kind: "ident", value, start });
      } else if (kind === SyntaxKind.NumericLiteral || kind === SyntaxKind.BigIntLiteral) {
        pushToken({ kind: "number", value, start });
      } else if (kind === SyntaxKind.StringLiteral) {
        pushToken({ kind: "string", value: scanner.getTokenValue(), start });
      } else if (OPAQUE_KINDS.has(kind)) {
        throw new Error(`${path}:${start - offset}: a literal outside the parsed tree`);
      } else {
        for (let k = 0; k < value.length; k++) {
          pushToken({ kind: "punct", value: value[k] ?? "", start: start + k });
        }
      }
    }
  };

  let cursor = offset;
  for (const { node, start } of opaqueNodes(ast, text)) {
    scanCode(cursor, start);
    cursor = node.end;
    switch (node.kind) {
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NoSubstitutionTemplateLiteral:
        pushToken({ kind: "string", value: (node as StringLiteralLikeNode).text, start });
        break;
      case SyntaxKind.RegularExpressionLiteral:
        pushToken({ kind: "regex", value: text.slice(start, node.end), start });
        break;
      case SyntaxKind.TemplateHead:
        pushToken({ kind: "punct", value: "`", start });
        pushToken({ kind: "punct", value: "{", start: node.end - 1 });
        break;
      case SyntaxKind.TemplateMiddle:
        pushToken({ kind: "punct", value: "}", start });
        pushToken({ kind: "punct", value: "{", start: node.end - 1 });
        break;
      case SyntaxKind.TemplateTail:
        pushToken({ kind: "punct", value: "}", start });
        if (isTerminatedTemplate(text, node.end)) {
          pushToken({ kind: "punct", value: "`", start: node.end - 1 });
        }
        break;
    }
  }
  scanCode(cursor, text.length);
  return { tokens, comments };
}
