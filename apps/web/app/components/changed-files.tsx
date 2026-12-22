import { type ChangedFile, type DiffRow, diffRows } from "../lib/commits.js";
import { countOf } from "../lib/counts.js";
import type { PageLinks } from "../lib/pages.js";
import { OMITTED_REASON } from "../lib/pulls.js";
import { shownName } from "./code-path.js";
import { Message } from "./message.js";
import { Pager } from "./pager.js";
import "./changed-files.css";

/** Diff rows a page draws as a table at most; files past it are shown as plain text. */
export const DRAWN_ROWS_PER_PAGE = 2_000;

const STATUS_TEXT: Record<ChangedFile["status"], string> = {
  added: "added",
  removed: "removed",
  modified: "modified",
  renamed: "renamed",
  changed: "mode changed",
};

const LINES_UNCOUNTED: ReadonlySet<NonNullable<ChangedFile["patch_omitted"]>> = new Set([
  "too_large",
  "budget",
]);

const shownPath = (path: string) => path.split("/").map(shownName).join("/");

function PathName({ path }: { path: string }) {
  const cut = path.lastIndexOf("/") + 1;
  return (
    <>
      {cut > 0 && <span className="changed-folder">{shownPath(path.slice(0, cut))}</span>}
      <span className="changed-base">{shownName(path.slice(cut))}</span>
    </>
  );
}

export function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="changed-stat">
      <span className="changed-added">
        +{additions.toLocaleString("en")}
        <span className="visually-hidden">{additions === 1 ? " addition" : " additions"}</span>
      </span>{" "}
      <span className="changed-removed">
        −{deletions.toLocaleString("en")}
        <span className="visually-hidden">{deletions === 1 ? " deletion" : " deletions"}</span>
      </span>
    </span>
  );
}

function noHunksText(file: ChangedFile): string {
  if (file.patch_omitted) return OMITTED_REASON[file.patch_omitted];
  if (file.status === "renamed") return "Renamed without changes.";
  if (file.status === "changed") return "Only its mode changed.";
  if (file.status === "added") return "An empty file was added.";
  if (file.status === "removed") return "An empty file was removed.";
  return "No changes to show.";
}

const SIGN: Record<"add" | "del" | "ctx", string> = { add: "+", del: "-", ctx: " " };

function DiffTable({ rows }: { rows: DiffRow[] }) {
  return (
    <table className="changed-diff">
      <thead className="visually-hidden">
        <tr>
          <th scope="col">Old line</th>
          <th scope="col">New line</th>
          <th scope="col">Change</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) =>
          row.kind === "hunk" || row.kind === "note" ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are a fixed patch's lines, never reordered.
            <tr key={i} data-kind={row.kind}>
              <td colSpan={3}>{row.text}</td>
            </tr>
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are a fixed patch's lines, never reordered.
            <tr key={i} data-kind={row.kind}>
              <td className="changed-num">{row.old ?? ""}</td>
              <td className="changed-num">{row.new ?? ""}</td>
              <td className="changed-code">
                <span className="changed-sign">{SIGN[row.kind]}</span>
                {row.text}
              </td>
            </tr>
          ),
        )}
      </tbody>
    </table>
  );
}

type Drawn =
  | { readonly as: "table"; readonly rows: DiffRow[] }
  | { readonly as: "text"; readonly patch: string }
  | { readonly as: "none" };

function drawnFiles(files: readonly ChangedFile[]): Drawn[] {
  let left = DRAWN_ROWS_PER_PAGE;
  return files.map((file) => {
    if (!file.patch) return { as: "none" };
    const rows = left > 0 ? diffRows(file.patch, left) : null;
    if (rows === null) {
      left = 0;
      return { as: "text", patch: file.patch };
    }
    left -= rows.length;
    return { as: "table", rows };
  });
}

const linesCounted = (file: ChangedFile) =>
  !file.patch_omitted || !LINES_UNCOUNTED.has(file.patch_omitted);

function FileStat({ file }: { file: ChangedFile }) {
  return linesCounted(file) ? (
    <DiffStat additions={file.additions} deletions={file.deletions} />
  ) : (
    <span className="changed-stat">lines not counted</span>
  );
}

function FileSection({ file, index, drawn }: { file: ChangedFile; index: number; drawn: Drawn }) {
  const headingId = `file-${index}-name`;
  return (
    <section className="changed-file" id={`file-${index}`} aria-labelledby={headingId}>
      <header className="changed-file-head">
        <h3 id={headingId} className="changed-file-name">
          {file.previous_filename !== undefined && (
            <>
              <span className="changed-folder">{shownPath(file.previous_filename)}</span> →{" "}
            </>
          )}
          <PathName path={file.filename} />
        </h3>
        <p className="changed-facts">
          <span className="changed-status">{STATUS_TEXT[file.status]}</span>
          <FileStat file={file} />
          {file.approximate && (
            <span title="The comparison stopped early: these are right but may not be the shortest changes.">
              approximate
            </span>
          )}
        </p>
      </header>
      {drawn.as === "none" ? (
        <p className="changed-none">{noHunksText(file)}</p>
      ) : (
        <section
          className="changed-body"
          aria-label={`Changes to ${file.filename}`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must take focus, so the keyboard can scroll a wide diff.
          tabIndex={0}
        >
          {drawn.as === "table" ? (
            <DiffTable rows={drawn.rows} />
          ) : (
            <>
              <p className="changed-none">
                This page shows many changes: this file's are plain text.
              </p>
              <pre className="changed-plain">{drawn.patch}</pre>
            </>
          )}
        </section>
      )}
    </section>
  );
}

export function ChangedFiles({
  files,
  truncated,
  pages,
}: {
  files: readonly ChangedFile[];
  truncated: boolean;
  pages: PageLinks;
}) {
  const counted = files.filter(linesCounted);
  const uncounted = files.length - counted.length;
  const added = counted.reduce((sum, f) => sum + f.additions, 0);
  const removed = counted.reduce((sum, f) => sum + f.deletions, 0);
  const drawn = drawnFiles(files);
  const paged = pages.next !== null || pages.first !== null;
  return (
    <section className="changed-files" aria-labelledby="changed-files-summary">
      <p className="changed-summary" id="changed-files-summary">
        <strong>
          {countOf(files.length, "file", "files")} changed{paged && " on this page"}
        </strong>
        {counted.length === 0 && uncounted > 0 ? (
          <span>Changed lines not counted</span>
        ) : (
          <span>
            <span className="changed-added">{countOf(added, "addition", "additions")}</span>,{" "}
            <span className="changed-removed">{countOf(removed, "deletion", "deletions")}</span>
            {uncounted > 0 && `, not counting ${countOf(uncounted, "file", "files")}`}
          </span>
        )}
      </p>
      {truncated && (
        <Message tone="warning" announce={false}>
          More than 3,000 files changed: only the first 3,000 are listed.
        </Message>
      )}
      {files.length === 0 ? (
        <p className="muted">No files changed{paged && " on this page"}.</p>
      ) : (
        <>
          <nav aria-label="Changed files" className="changed-index">
            {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility). */}
            <ol role="list">
              {files.map((f, i) => (
                <li key={f.filename}>
                  <a href={`#file-${i}`}>
                    <PathName path={f.filename} />
                  </a>
                  <span className="changed-facts">
                    <span className="changed-status">{STATUS_TEXT[f.status]}</span>
                    <FileStat file={f} />
                  </span>
                </li>
              ))}
            </ol>
          </nav>
          {files.map((f, i) => (
            <FileSection key={f.filename} file={f} index={i} drawn={drawn[i] ?? { as: "none" }} />
          ))}
        </>
      )}
      <Pager links={pages} label="Changed file" />
    </section>
  );
}
