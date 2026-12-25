import type { PullFile } from "../lib/pulls.js";
import { shownName } from "./code-path.js";
import "./changed-file.css";

/** A changed file as the page lists it: its hunks travel apart, or not at all (`hasPatch`). */
export type FileEntry = Omit<PullFile, "patch"> & { hasPatch: boolean };

const STATUS_TEXT: Record<PullFile["status"], string> = {
  added: "added",
  removed: "removed",
  modified: "modified",
  renamed: "renamed",
  changed: "mode changed",
};

const STATUS_LETTER: Record<PullFile["status"], string> = {
  added: "A",
  removed: "D",
  modified: "M",
  renamed: "R",
  changed: "C",
};

/** `brief` draws the status as one letter and keeps its words for assistive technology. */
export function FileStatus({
  status,
  brief = false,
}: {
  status: PullFile["status"];
  brief?: boolean;
}) {
  if (brief)
    return (
      <span className="file-status" data-status={status} data-brief title={STATUS_TEXT[status]}>
        <span aria-hidden="true">{STATUS_LETTER[status]}</span>
        <span className="visually-hidden">{STATUS_TEXT[status]}</span>
      </span>
    );
  return (
    <span className="file-status" data-status={status}>
      {STATUS_TEXT[status]}
    </span>
  );
}

export function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="diffstat">
      <span className="added">
        +{additions.toLocaleString("en")}
        <span className="visually-hidden">{additions === 1 ? " addition" : " additions"}</span>
      </span>{" "}
      <span className="removed">
        −{deletions.toLocaleString("en")}
        <span className="visually-hidden">{deletions === 1 ? " deletion" : " deletions"}</span>
      </span>
    </span>
  );
}

export const shownPath = (path: string) => path.split("/").map(shownName).join("/");

export function PathName({ path }: { path: string }) {
  const cut = path.lastIndexOf("/") + 1;
  return (
    <>
      {cut > 0 && <span className="path-folder">{shownPath(path.slice(0, cut))}</span>}
      <span className="path-base">{shownName(path.slice(cut))}</span>
    </>
  );
}
