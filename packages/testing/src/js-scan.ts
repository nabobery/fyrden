import { posix } from "node:path";
import {
  createScanner,
  getShebang,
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
  readonly ast: SourceFile;
}

/**
 * Parses JS/TS sources with TypeScript's own parser, as ES modules. One parser
 * holds one tsgo process; close it when done.
 */
export interface SourceParser {
  parse(sources: readonly SourceText[]): ParsedSource[];
  close(): void;
}

const VIRTUAL_ROOT = "/fyrden-source-parser";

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
  const directories = new Set<string>();
  const fs: FileSystem = {
    readFile: (name) => files.get(name) ?? null,
    fileExists: (name) => files.has(name),
    directoryExists: (name) => directories.has(name),
    getAccessibleEntries: () => ({ files: [], directories: [] }),
    realpath: (name) => name,
  };
  const api = new API({ cwd: VIRTUAL_ROOT, fs });
  let batch = 0;

  return {
    parse(sources) {
      if (sources.length === 0) return [];
      const dir = `${VIRTUAL_ROOT}/${batch++}`;
      const config = `${dir}/tsconfig.json`;
      const names = sources.map(({ path }) => `${dir}/${path}`);
      for (const [k, { text }] of sources.entries()) files.set(names[k] ?? "", text);
      for (const name of names) {
        for (let d = posix.dirname(name); !directories.has(d); d = posix.dirname(d)) {
          directories.add(d);
        }
      }
      files.set(
        config,
        JSON.stringify({
          compilerOptions: COMPILER_OPTIONS,
          files: sources.map(({ path }) => path),
        }),
      );
      try {
        using snapshot = api.updateSnapshot({ openProjects: [config] });
        const program = snapshot.getProject(config)?.program;
        return sources.map((source, k) => {
          const ast = program?.getSourceFile(names[k] ?? "");
          if (ast === undefined) throw new Error(`TypeScript did not parse ${source.path}`);
          return { ...source, ast };
        });
      } finally {
        files.clear();
        directories.clear();
        api.updateSnapshot({ closeProjects: [config] }).dispose();
      }
    },
    close() {
      api.close();
    },
  };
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

/** JSX text has no leading trivia: a `//` at its start is text, not a comment. */
function startOf(node: Node, text: string): number {
  return node.kind === SyntaxKind.JsxText ? node.pos : skipTrivia(text, node.pos);
}

function opaqueNodes(
  ast: SourceFile,
  text: string,
): { readonly node: Node; readonly start: number }[] {
  const found: { readonly node: Node; readonly start: number }[] = [];
  const visit = (node: Node): void => {
    if (!OPAQUE_KINDS.has(node.kind)) {
      node.forEachChild(visit);
      return;
    }
    const start = startOf(node, text);
    if (start < node.end) found.push({ node, start });
  };
  visit(ast);
  return found.sort((a, b) => a.start - b.start);
}

/**
 * Lists a parsed source's code tokens and comments. The AST supplies every
 * string, template, regex and JSX text span; TypeScript's scanner tokenizes
 * only the code between them, where no token depends on parser context.
 * Punctuation yields one token per character, so `=>` is "=" then ">" and `#x`
 * is "#" then ident "x". A template literal with substitutions yields "`" at
 * its start and end, and "{" and "}" around each substitution, instead of a
 * string token.
 */
export function scanSource({ ast, text }: ParsedSource): JsScan {
  const tokens: JsToken[] = [];
  const comments: CommentSpan[] = [];
  const scanner = createScanner(false, ast.languageVariant);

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
        comments.push({ kind: commentKind, text: value, start, end: start + value.length });
      } else if (kind === SyntaxKind.PrivateIdentifier) {
        tokens.push({ kind: "punct", value: "#", start });
        tokens.push({ kind: "ident", value: value.slice(1), start: start + 1 });
      } else if (tokenIsIdentifierOrKeyword(kind)) {
        tokens.push({ kind: "ident", value, start });
      } else if (kind === SyntaxKind.NumericLiteral || kind === SyntaxKind.BigIntLiteral) {
        tokens.push({ kind: "number", value, start });
      } else if (OPAQUE_KINDS.has(kind)) {
        throw new Error(
          `${ast.fileName}:${start}: the scanner found a literal the parser did not report`,
        );
      } else {
        for (let k = 0; k < value.length; k++) {
          tokens.push({ kind: "punct", value: value[k] ?? "", start: start + k });
        }
      }
    }
  };

  let cursor = getShebang(text)?.length ?? 0;
  for (const { node, start } of opaqueNodes(ast, text)) {
    scanCode(cursor, start);
    cursor = node.end;
    switch (node.kind) {
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NoSubstitutionTemplateLiteral:
        tokens.push({ kind: "string", value: (node as StringLiteralLikeNode).text, start });
        break;
      case SyntaxKind.RegularExpressionLiteral:
        tokens.push({ kind: "regex", value: text.slice(start, node.end), start });
        break;
      case SyntaxKind.TemplateHead:
        tokens.push({ kind: "punct", value: "`", start });
        tokens.push({ kind: "punct", value: "{", start: node.end - 1 });
        break;
      case SyntaxKind.TemplateMiddle:
        tokens.push({ kind: "punct", value: "}", start });
        tokens.push({ kind: "punct", value: "{", start: node.end - 1 });
        break;
      case SyntaxKind.TemplateTail:
        tokens.push({ kind: "punct", value: "}", start });
        tokens.push({ kind: "punct", value: "`", start: node.end - 1 });
        break;
    }
  }
  scanCode(cursor, text.length);
  return { tokens, comments };
}
