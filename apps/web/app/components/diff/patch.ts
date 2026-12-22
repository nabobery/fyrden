import { utf8Length } from "../../lib/continuation.js";
import type { DiffSide } from "../../lib/pulls.js";

/*
 * A pull request file's hunks as the diff renderer reads them. The API gives
 * a file's hunks alone (from the first `@@` line, no file header), so the
 * renderer's parser is handed a fixed header and the file's own name and
 * kind are set after: a path is never parsed out of patch text, whatever
 * characters it holds.
 */

/** Line ranges a file's hunks show, per side: `[first, last]`, inclusive. */
export type ShownLines = Record<DiffSide, [number, number][]>;

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The lines each side of `patch` shows (its hunks' ranges; context lines count for both). */
export function shownLines(patch: string): ShownLines {
  const shown: ShownLines = { LEFT: [], RIGHT: [] };
  for (const line of patch.split("\n")) {
    const m = HUNK_HEADER.exec(line);
    if (!m) continue;
    const oldStart = Number(m[1]);
    const oldCount = m[2] === undefined ? 1 : Number(m[2]);
    const newStart = Number(m[3]);
    const newCount = m[4] === undefined ? 1 : Number(m[4]);
    if (oldCount > 0) shown.LEFT.push([oldStart, oldStart + oldCount - 1]);
    if (newCount > 0) shown.RIGHT.push([newStart, newStart + newCount - 1]);
  }
  return shown;
}

export function isShown(shown: ShownLines, side: DiffSide, line: number): boolean {
  return shown[side].some(([first, last]) => line >= first && line <= last);
}

export const rendererSide = (side: DiffSide): "deletions" | "additions" =>
  side === "LEFT" ? "deletions" : "additions";

export const apiSide = (side: "deletions" | "additions" | undefined): DiffSide =>
  side === "deletions" ? "LEFT" : "RIGHT";

/** The text the renderer parses for a file: a fixed header, then the API's hunks. */
export function rendererPatch(hunks: string): string {
  return `--- a/file\n+++ b/file\n${hunks}`;
}

export function changeType(
  status: string,
  hasChanges: boolean,
): "new" | "deleted" | "rename-pure" | "rename-changed" | "change" {
  if (status === "added") return "new";
  if (status === "removed") return "deleted";
  if (status === "renamed") return hasChanges ? "rename-changed" : "rename-pure";
  return "change";
}

/** The most a plain diff draws of one file, in lines and in UTF-8 bytes of patch (both Proposed). */
export const PLAIN_DIFF_MAX_LINES = 200;
export const PLAIN_DIFF_MAX_BYTES = 16 * 1024;

export interface PatchStart {
  readonly patch: string;
  /** The patch goes on past `patch`. */
  readonly cut: boolean;
}

/** The whole lines `patch` starts with that a plain diff's bounds allow. */
export function startOfPatch(patch: string): PatchStart {
  let end = 0;
  let bytes = 0;
  for (let lines = 0; lines < PLAIN_DIFF_MAX_LINES && end < patch.length; lines++) {
    const newline = patch.indexOf("\n", end);
    const next = newline === -1 ? patch.length : newline + 1;
    const room = PLAIN_DIFF_MAX_BYTES - bytes;
    if (next - end > room) break;
    const size = utf8Length(patch.slice(end, next));
    if (size > room) break;
    bytes += size;
    end = next;
  }
  return { patch: patch.slice(0, end), cut: end < patch.length };
}

export interface PlainLine {
  /** Its place among the patch's lines. */
  readonly at: number;
  readonly kind: "hunk" | "context" | "added" | "removed" | "note";
  /** Its number on each side it is on; a hunk's header has those of the lines it starts at. */
  readonly oldLine: number | null;
  readonly newLine: number | null;
  /** The line with its `+`, `-` or space. */
  readonly text: string;
}

/** The lines of `patch`, numbered from its hunk headers; it may end partway through a hunk. */
export function plainLines(patch: string): PlainLine[] {
  const texts = patch.split("\n");
  if (texts.at(-1) === "") texts.pop();
  let oldLine = 0;
  let newLine = 0;
  return texts.map((raw, at): PlainLine => {
    // A browser reads a carriage return in HTML as another line's end.
    const text = raw.replaceAll("\r", "");
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      return { at, kind: "hunk", oldLine, newLine, text };
    }
    if (raw.startsWith("+")) return { at, kind: "added", oldLine: null, newLine: newLine++, text };
    if (raw.startsWith("-"))
      return { at, kind: "removed", oldLine: oldLine++, newLine: null, text };
    if (raw.startsWith("\\")) return { at, kind: "note", oldLine: null, newLine: null, text };
    return { at, kind: "context", oldLine: oldLine++, newLine: newLine++, text };
  });
}
