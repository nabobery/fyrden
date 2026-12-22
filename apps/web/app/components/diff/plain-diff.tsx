import type { Thread } from "../../lib/pulls.js";
import { type PatchStart, plainLines, startOfPatch } from "./patch.js";
import { LineThreads } from "./thread.js";
import "./plain-diff.css";

/**
 * A file's hunks as numbered lines, without the diff renderer: what the server draws, and what
 * stands in until the renderer is ready. Never more than `startOfPatch` allows, however long
 * `patch` is; `cut` says `patch` was already shortened.
 */
export function PlainDiff({ patch, cut = false }: { patch: string; cut?: boolean }) {
  const start = startOfPatch(patch);
  // A first hunk from the top of the file separates nothing: the renderer draws no row for it.
  const lines = plainLines(start.patch).filter(
    (l) => l.at > 0 || l.kind !== "hunk" || Math.max(l.oldLine ?? 0, l.newLine ?? 0) > 1,
  );
  const digits = String(
    lines.reduce((most, l) => Math.max(most, l.oldLine ?? 0, l.newLine ?? 0), 0),
  ).length;
  const number = (line: number | null) => String(line ?? "").padStart(digits);
  return (
    <>
      <pre className="plain-diff">
        <code>
          {lines.map((l) => (
            <span key={l.at} className="plain-diff-line" data-kind={l.kind}>
              {l.kind !== "hunk" && (
                <span className="plain-diff-numbers">
                  {`${number(l.oldLine)} ${number(l.newLine)}`}
                </span>
              )}
              <span className="plain-diff-text">{l.text}</span>
            </span>
          ))}
        </code>
      </pre>
      {(cut || start.cut) && (
        <p className="muted plain-diff-cut">
          Only the start of these changes is shown until they are drawn in full.
        </p>
      )}
    </>
  );
}

/** A file waiting for the renderer: its plain diff, then the threads the renderer will place. */
export function UndrawnDiff({
  patch,
  threads,
  viewer,
  canAct,
}: Pick<PatchStart, "patch"> & { threads: Thread[]; viewer: string | null; canAct: boolean }) {
  return (
    <div>
      <PlainDiff patch={patch} />
      <LineThreads threads={threads} viewer={viewer} canAct={canAct} />
    </div>
  );
}
