export type JsToken =
  | { readonly kind: "ident"; readonly value: string; readonly start: number }
  | { readonly kind: "number"; readonly value: string; readonly start: number }
  | { readonly kind: "string"; readonly value: string; readonly start: number }
  | { readonly kind: "regex"; readonly value: string; readonly start: number }
  | { readonly kind: "jsx"; readonly value: string; readonly start: number }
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

const EXPRESSION_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "instanceof",
  "yield",
  "await",
]);

const CONTROL_KEYWORDS = new Set(["if", "while", "for", "with"]);

const DECLARATION_KEYWORDS = new Set(["const", "let", "var"]);

const MAX_JSX_DEPTH = 64;

type ParenKind = "for-head" | "control" | "function" | "other";

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentContinue(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isLineBreak(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

function isPunctToken(token: JsToken | undefined, value: string): boolean {
  return token?.kind === "punct" && token.value === value;
}

function isMemberName(tokens: readonly JsToken[], index: number): boolean {
  const dot = tokens[index - 1];
  if (!isPunctToken(dot, ".")) return false;
  const before = tokens[index - 2];
  return !(isPunctToken(before, ".") && before?.start === (dot?.start ?? 0) - 1);
}

function endsForOfTarget(tokens: readonly JsToken[], index: number): boolean {
  const token = tokens[index];
  if (token?.kind === "punct")
    return token.value === "]" || token.value === "}" || token.value === ")";
  if (token?.kind !== "ident" || DECLARATION_KEYWORDS.has(token.value)) return false;
  if (!EXPRESSION_KEYWORDS.has(token.value) || token.value === "of") return true;
  const before = tokens[index - 1];
  const declared = before?.kind === "ident" && DECLARATION_KEYWORDS.has(before.value);
  return declared || isMemberName(tokens, index);
}

function isOperand(tokens: readonly JsToken[], index: number): boolean {
  const token = tokens[index];
  if (token === undefined) return false;
  if (token.kind === "ident") {
    return !EXPRESSION_KEYWORDS.has(token.value) || isMemberName(tokens, index);
  }
  if (token.kind === "punct") return token.value === ")" || token.value === "]";
  return true;
}

/**
 * Splits JS/TS source into code tokens and comment spans without a parser.
 * String, template, regex and JSX text never yield tokens or comments;
 * `${}` and JSX `{}` expressions are scanned as code. A template with an
 * expression yields "`" before its first expression and after its end, and
 * "{" / "}" around each expression, instead of a string token. JSX elements
 * are recognised only with `jsx: true`, only when closed by their own tag,
 * and yield a "jsx" token at their start and end. A quoted string ends at an
 * unescaped CR or LF.
 */
export function scanJs(source: string, options: { readonly jsx?: boolean } = {}): JsScan {
  const jsx = options.jsx ?? false;
  const tokens: JsToken[] = [];
  const comments: CommentSpan[] = [];
  const parens: { readonly kind: ParenKind; readonly depth: number }[] = [];
  const failedJsx = new Set<number>();
  const n = source.length;
  let i = 0;
  let jsxDepth = 0;
  let lastParen: ParenKind = "other";
  let lastBraceClosedExpression = false;
  let functionParamsPending = false;
  let functionBodyPending = false;
  let braceBracketDepth = 0;
  let forOfOperatorStart = -1;

  const at = (offset: number) => source.charCodeAt(offset);

  const expressionMayStart = (): boolean => {
    const previous = tokens.at(-1);
    if (previous === undefined) return true;
    if (previous.kind === "ident") {
      if (previous.value === "of") return previous.start === forOfOperatorStart;
      return EXPRESSION_KEYWORDS.has(previous.value) && !isMemberName(tokens, tokens.length - 1);
    }
    if (previous.kind !== "punct") return false;
    if (previous.value === ")") return lastParen === "control" || lastParen === "for-head";
    if (previous.value === "}") return !lastBraceClosedExpression;
    if (previous.value === "]" || previous.value === "`") return false;
    if (previous.value === "!") return !isOperand(tokens, tokens.length - 2);
    if (previous.value === "+" || previous.value === "-") {
      const before = tokens.at(-2);
      const postfix =
        isPunctToken(before, previous.value) &&
        before?.start === previous.start - 1 &&
        isOperand(tokens, tokens.length - 3);
      return !postfix;
    }
    return true;
  };

  const inExpression = (): boolean => {
    const previous = tokens.at(-1);
    if (previous === undefined || !expressionMayStart()) return false;
    if (previous.kind === "ident") return previous.value !== "else" && previous.value !== "do";
    return !(
      previous.value === ")" ||
      previous.value === ";" ||
      previous.value === "{" ||
      previous.value === "}"
    );
  };

  const atForHeadTopLevel = (): boolean => {
    const top = parens.at(-1);
    return top?.kind === "for-head" && top.depth === braceBracketDepth;
  };

  const endForOfHead = (): void => {
    const top = parens.at(-1);
    if (top?.kind === "for-head") parens[parens.length - 1] = { ...top, kind: "control" };
  };

  const opensExpressionBrace = (): boolean => {
    const previous = tokens.at(-1);
    if (previous === undefined || !inExpression()) return false;
    const arrow =
      previous.value === ">" &&
      isPunctToken(tokens.at(-2), "=") &&
      tokens.at(-2)?.start === previous.start - 1;
    return !arrow;
  };

  const controlHeaderKind = (): ParenKind | null => {
    let index = tokens.length - 1;
    if (tokens[index]?.kind === "ident" && tokens[index]?.value === "await") index--;
    const keyword = tokens[index];
    const opens =
      keyword?.kind === "ident" &&
      CONTROL_KEYWORDS.has(keyword.value) &&
      !isMemberName(tokens, index) &&
      (index === tokens.length - 1 || keyword.value === "for");
    if (!opens) return null;
    return keyword.value === "for" ? "for-head" : "control";
  };

  const skipComment = (): boolean => {
    if (at(i) !== 47) return false;
    const start = i;
    if (at(i + 1) === 47) {
      let end = i + 2;
      while (end < n && !isLineBreak(at(end))) end++;
      comments.push({ kind: "line", text: source.slice(start, end), start, end });
      i = end;
      return true;
    }
    if (at(i + 1) === 42) {
      const close = source.indexOf("*/", i + 2);
      const end = close === -1 ? n : close + 2;
      comments.push({ kind: "block", text: source.slice(start, end), start, end });
      i = end;
      return true;
    }
    return false;
  };

  const quoted = (): void => {
    const start = i;
    const quote = at(i);
    let value = "";
    let chunk = i + 1;
    i = chunk;
    while (i < n) {
      const c = at(i);
      if (c === quote || c === 10 || c === 13) break;
      if (c === 92 && i + 1 < n) {
        value += source.slice(chunk, i);
        const next = at(i + 1);
        if (next === 13 && at(i + 2) === 10) i += 3;
        else {
          if (!isLineBreak(next)) value += source[i + 1] ?? "";
          i += 2;
        }
        chunk = i;
      } else {
        i++;
      }
    }
    value += source.slice(chunk, i);
    if (at(i) === quote) i++;
    tokens.push({ kind: "string", value, start });
  };

  const template = (): void => {
    const start = i;
    i++;
    let value = "";
    let chunk = i;
    let hasExpression = false;
    while (i < n) {
      const c = at(i);
      if (c === 96) {
        value += source.slice(chunk, i);
        i++;
        if (hasExpression) tokens.push({ kind: "punct", value: "`", start: i - 1 });
        else tokens.push({ kind: "string", value, start });
        return;
      }
      if (c === 92 && i + 1 < n) {
        value += source.slice(chunk, i) + (source[i + 1] ?? "");
        i += 2;
        chunk = i;
        continue;
      }
      if (c === 36 && at(i + 1) === 123) {
        if (!hasExpression) tokens.push({ kind: "punct", value: "`", start });
        hasExpression = true;
        tokens.push({ kind: "punct", value: "{", start: i + 1 });
        i += 2;
        nestedCode();
        chunk = i;
        continue;
      }
      i++;
    }
    if (!hasExpression) tokens.push({ kind: "string", value: value + source.slice(chunk), start });
  };

  const regex = (): boolean => {
    const start = i;
    let j = i + 1;
    let inClass = false;
    while (j < n) {
      const c = at(j);
      if (isLineBreak(c)) return false;
      if (c === 92) {
        j += 2;
        continue;
      }
      if (c === 91) inClass = true;
      else if (c === 93) inClass = false;
      else if (c === 47 && !inClass) break;
      j++;
    }
    if (j >= n) return false;
    j++;
    while (j < n && isIdentContinue(at(j))) j++;
    tokens.push({ kind: "regex", value: source.slice(start, j), start });
    i = j;
    return true;
  };

  const skipJsxSpace = () => {
    while (i < n && (at(i) <= 32 || skipComment())) if (at(i) <= 32) i++;
  };

  const readJsxName = (): string => {
    const start = i;
    while (i < n) {
      const c = at(i);
      if (isIdentContinue(c) || c === 45 || c === 46 || c === 58) i++;
      else break;
    }
    return source.slice(start, i);
  };

  const skipTypeArguments = (): boolean => {
    let depth = 0;
    let braceDepth = 0;
    while (i < n) {
      if (skipComment()) continue;
      const c = at(i);
      if (c === 34 || c === 39 || c === 96) {
        i++;
        while (i < n && at(i) !== c && !isLineBreak(at(i))) i += at(i) === 92 ? 2 : 1;
      } else if (c === 60) depth++;
      else if (c === 123) braceDepth++;
      else if (c === 125) {
        if (--braceDepth < 0) return false;
      } else if (c === 62 && at(i - 1) !== 61 && --depth === 0) {
        i++;
        return true;
      } else if (c === 59 && braceDepth === 0) return false;
      i++;
    }
    return false;
  };

  const jsxExpression = (): boolean => {
    tokens.push({ kind: "punct", value: "{", start: i });
    i++;
    return nestedCode();
  };

  const jsxClosingTag = (name: string): boolean => {
    i += 2;
    skipJsxSpace();
    const closing = readJsxName();
    skipJsxSpace();
    if (closing !== name || at(i) !== 62) return false;
    i++;
    return true;
  };

  const jsxChildren = (name: string): boolean => {
    while (i < n) {
      const c = at(i);
      if (c === 123) {
        if (!jsxExpression()) return false;
      } else if (c === 60 && at(i + 1) === 47) return jsxClosingTag(name);
      else if (c === 60) {
        if (!jsxElement()) return false;
      } else i++;
    }
    return false;
  };

  const jsxElement = (): boolean => {
    const start = i;
    if (failedJsx.has(start) || jsxDepth >= MAX_JSX_DEPTH) return false;
    const tokenCount = tokens.length;
    const commentCount = comments.length;
    const savedParens = parens.slice();
    const savedLastParen = lastParen;
    const savedLastBrace = lastBraceClosedExpression;
    const savedFunctionParams = functionParamsPending;
    const savedFunctionBody = functionBodyPending;
    const savedDepth = braceBracketDepth;
    const savedForOf = forOfOperatorStart;
    const fail = (): false => {
      jsxDepth--;
      failedJsx.add(start);
      i = start;
      lastBraceClosedExpression = savedLastBrace;
      tokens.length = tokenCount;
      comments.length = commentCount;
      parens.splice(0, parens.length, ...savedParens);
      lastParen = savedLastParen;
      functionParamsPending = savedFunctionParams;
      functionBodyPending = savedFunctionBody;
      braceBracketDepth = savedDepth;
      forOfOperatorStart = savedForOf;
      return false;
    };
    jsxDepth++;
    i++;
    let name = "";
    if (at(i) !== 62) {
      if (!isIdentStart(at(i))) return fail();
      name = readJsxName();
      if (at(i) === 60 && !skipTypeArguments()) return fail();
    }
    tokens.push({ kind: "jsx", value: name, start });
    let closed = false;
    while (!closed && i < n) {
      skipJsxSpace();
      const c = at(i);
      if (c === 47 && at(i + 1) === 62) {
        i += 2;
        closed = true;
      } else if (c === 62) {
        i++;
        if (!jsxChildren(name)) return fail();
        closed = true;
      } else if (c === 123) {
        if (!jsxExpression()) return fail();
      } else if (c === 34 || c === 39) {
        const close = source.indexOf(source[i] ?? "", i + 1);
        if (close === -1) return fail();
        i = close + 1;
      } else if (c === 61) i++;
      else if (isIdentStart(c)) readJsxName();
      else return fail();
    }
    if (!closed) return fail();
    jsxDepth--;
    tokens.push({ kind: "jsx", value: "/", start: i - 1 });
    return true;
  };

  function nestedCode(): boolean {
    braceBracketDepth++;
    const closed = code(true);
    braceBracketDepth--;
    if (closed) tokens.push({ kind: "punct", value: "}", start: i - 1 });
    return closed;
  }

  function code(nested: boolean): boolean {
    const braces: boolean[] = [];
    while (i < n) {
      const c = at(i);
      if (c <= 32 || c === 0x2028 || c === 0x2029) {
        i++;
        continue;
      }
      if (skipComment()) continue;
      const start = i;
      if (c === 47 && expressionMayStart() && regex()) continue;
      if (jsx && c === 60 && expressionMayStart() && jsxElement()) continue;
      if (c === 34 || c === 39) {
        quoted();
        continue;
      }
      if (c === 96) {
        template();
        continue;
      }
      if (isDigit(c) || (c === 46 && isDigit(at(i + 1)))) {
        let end = i + 1;
        while (end < n && (isIdentContinue(at(end)) || at(end) === 46)) end++;
        tokens.push({ kind: "number", value: source.slice(i, end), start });
        i = end;
        continue;
      }
      if (isIdentStart(c)) {
        let end = i + 1;
        while (end < n && isIdentContinue(at(end))) end++;
        const value = source.slice(i, end);
        if (value === "function" && !isMemberName(tokens, tokens.length)) {
          functionParamsPending = inExpression();
        }
        if (value === "of" && atForHeadTopLevel() && endsForOfTarget(tokens, tokens.length - 1)) {
          forOfOperatorStart = start;
          endForOfHead();
        }
        tokens.push({ kind: "ident", value, start });
        i = end;
        continue;
      }
      if (c === 123) {
        braces.push(functionBodyPending || opensExpressionBrace());
        functionBodyPending = false;
        braceBracketDepth++;
      } else if (c === 125) {
        if (braces.length === 0 && nested) {
          i++;
          return true;
        }
        lastBraceClosedExpression = braces.pop() ?? false;
        braceBracketDepth--;
      } else if (c === 91) braceBracketDepth++;
      else if (c === 93) braceBracketDepth--;
      else if (c === 40) {
        const kind = controlHeaderKind() ?? (functionParamsPending ? "function" : "other");
        parens.push({ kind, depth: braceBracketDepth });
        functionParamsPending = false;
      } else if (c === 41) {
        lastParen = parens.pop()?.kind ?? "other";
        functionBodyPending = lastParen === "function";
      } else if (c === 59) functionBodyPending = false;
      if ((c === 59 || c === 61 || c === 44) && atForHeadTopLevel()) endForOfHead();
      tokens.push({ kind: "punct", value: source[i] ?? "", start });
      i++;
    }
    return false;
  }

  code(false);
  return { tokens, comments };
}
