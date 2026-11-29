import {
  type CheckOutput,
  checkNameKey,
  MAX_CHECK_NAME_LENGTH,
  MAX_CHECK_SUMMARY_LENGTH,
} from "@fyrden/domain";
import type { WorkflowErrorCode } from "@fyrden/domain/ci";
import type { VarsError } from "./spec.js";

/*
 * The check a run publishes when its workflow fails to plan. Check
 * summaries share one key space per commit (the folded name, one CI
 * source), so the name carries the workflow file's exact path and the
 * SHA-256 of that path: two files whose paths fold alike (`ci.yml`,
 * `CI.yml`) or share a hash prefix keep separate checks, and no job's name
 * can take one over, as job checks may not use the prefix.
 */

/** Check names starting with this (compared folded) are the plan-failure checks'. */
export const WORKFLOW_FILE_PREFIX = "workflow file:";

const utf8 = new TextEncoder();

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it replaces.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * `workflow file: <path> (<sha256 of path>)`: control characters in the
 * path replaced by U+FFFD and the path cut, by code points, so the name
 * stays within the 255 characters a check name may have.
 */
export async function workflowFileCheckName(path: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", utf8.encode(path));
  const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const head = `${WORKFLOW_FILE_PREFIX} `;
  const tail = ` (${hex})`;
  const room = MAX_CHECK_NAME_LENGTH - head.length - tail.length;
  const shown = [...path.replace(CONTROL, "�")].slice(0, room).join("");
  return `${head}${shown}${tail}`;
}

/** Whether a job's check name is one only plan-failure checks may use. */
export function isReservedCheckName(name: string): boolean {
  return checkNameKey(name).startsWith(WORKFLOW_FILE_PREFIX);
}

export const MAX_ERRORS_SHOWN = 10;

export interface PlanError {
  readonly code: string;
  readonly line: number;
  readonly column: number;
}

// A summary is read with `statuses:read` and sent to webhooks, so it never carries an error's
// message or YAML path: both can quote the workflow's text (a key, a tag, a reference), which may
// hold a credential. Each error is named by its code alone.
const ERROR_SENTENCES = {
  unknown_key: "a key workflows do not have",
  unsupported_key: "a key Fyrden does not support",
  unsupported_value: "a value Fyrden does not support",
  invalid_type: "a value of the wrong type",
  invalid_value: "a value that is not valid here",
  missing_key: "a required key is missing",
  duplicate_key: "a key given twice",
  yaml_syntax: "the file is not valid YAML",
  yaml_too_complex: "the YAML is too complex to read",
  multiple_documents: "the file holds more than one YAML document",
  invalid_encoding: "the file is not valid UTF-8",
  file_too_large: "the file is too large",
  limit_exceeded: "a limit on workflows is exceeded",
  unknown_job: "a job the workflow does not define is named",
  dependency_cycle: "jobs depend on each other in a cycle",
  too_many_errors: "more errors than one file reports",
  expression_syntax: "an expression is not valid",
  unknown_context: "an expression names a context that does not exist",
  unknown_function: "an expression calls a function that does not exist",
  context_not_available: "an expression uses a context not available here",
  function_not_available: "an expression calls a function not available here",
  expression_not_allowed: "an expression where none is allowed",
  expression_failed: "an expression could not be evaluated",
  condition_not_single_expression: "a condition that is not a single expression",
  variables_too_large: "the run's variables are too large",
} satisfies Record<WorkflowErrorCode | VarsError, string>;

const sentenceOf = (code: string) =>
  Object.hasOwn(ERROR_SENTENCES, code)
    ? `\`${code}\`: ${ERROR_SENTENCES[code as keyof typeof ERROR_SENTENCES]}.`
    : "an error that stops the workflow running.";

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it replaces.
const LINE_BREAKING = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

const plural = (n: number) => `${n} ${n === 1 ? "error" : "errors"}`;

function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * The output of a workflow file's plan-failure check: a line for each of
 * the first errors, `` `path`:line:column: code: sentence `` (no position
 * for an error at line 0), and a count of the rest. The parser's marker of
 * errors past its cap is not an error: it makes the count say there are
 * more than the run lists. Null for no errors.
 */
export function planFailureOutput(
  workflowPath: string,
  errors: readonly PlanError[],
): CheckOutput | null {
  const listed = errors.filter((error) => error.code !== "too_many_errors");
  const capped = listed.length < errors.length;
  if (listed.length === 0 && !capped) return null;
  const file = [...workflowPath.replace(LINE_BREAKING, "\uFFFD")];
  const lines: string[] = [];
  let used = 0;
  for (const error of listed.slice(0, MAX_ERRORS_SHOWN)) {
    const suffix = `${error.line > 0 ? `:${error.line}:${error.column}` : ""}: ${sentenceOf(error.code)}`;
    const room =
      MAX_CHECK_SUMMARY_LENGTH -
      used -
      (lines.length > 0 ? 1 : 0) -
      moreLength(listed.length - lines.length - 1, capped);
    let line = `- ${codeSpan(file.join(""))}${suffix}`;
    if ([...line].length > room) {
      const pathRoom = room - [...`- ${codeSpan("")}  ${suffix}`].length - 1;
      if (pathRoom < 1) break;
      line = `- ${codeSpan(`${file.slice(0, pathRoom).join("")}…`)}${suffix}`;
      if ([...line].length > room) break;
    }
    lines.push(line);
    used += [...line].length + (lines.length > 1 ? 1 : 0);
  }
  const rest = listed.length - lines.length;
  if (rest > 0 || capped) lines.push(more(rest, capped));
  return {
    title: `The workflow file could not run: ${capped ? "more than " : ""}${plural(listed.length)}`,
    summary: lines.join("\n"),
  };
}

const more = (n: number, capped: boolean) =>
  capped
    ? `- ${n > 0 ? `${n} more listed on the run, and ` : ""}more past what the run lists.`
    : `- ${n} more ${n === 1 ? "error" : "errors"}; the run lists every one.`;

const moreLength = (n: number, capped: boolean) =>
  n > 0 || capped ? more(n, capped).length + 1 : 0;
