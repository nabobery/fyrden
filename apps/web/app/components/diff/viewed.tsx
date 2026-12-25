import { useCallback, useEffect, useState } from "react";
import { shownPath } from "../changed-file.js";

/** What the marks of one head's files are kept under: a new head's files are unviewed again. */
export const viewedScope = (owner: string, repo: string, pull: number, headSha: string): string =>
  `fyrden.viewed:${owner}/${repo}/${pull}/${headSha}`;

const keyOf = (scope: string, file: string) => `${scope}/${file}`;

/** Reads the marks; none where storage is refused (a privacy setting makes any use of it throw). */
export function readViewed(
  storage: () => Pick<Storage, "getItem">,
  scope: string,
  files: readonly string[],
): ReadonlySet<string> {
  try {
    const kept = storage();
    return new Set(files.filter((file) => kept.getItem(keyOf(scope, file)) !== null));
  } catch {
    return new Set();
  }
}

/** Keeps or drops one file's mark, on its own key: another tab's marks are never written over. */
export function keepViewed(
  storage: () => Pick<Storage, "setItem" | "removeItem">,
  scope: string,
  file: string,
  on: boolean,
): void {
  try {
    if (on) storage().setItem(keyOf(scope, file), "1");
    else storage().removeItem(keyOf(scope, file));
  } catch {}
}

export interface Viewed {
  /** The files marked; null until the browser's marks are read (on the server, always). */
  readonly files: ReadonlySet<string> | null;
  readonly mark: (file: string, on: boolean) => void;
}

const browserStorage = () => localStorage;

export function useViewed(scope: string, files: readonly string[]): Viewed {
  const [held, setHeld] = useState<{ scope: string; files: ReadonlySet<string> } | null>(null);
  useEffect(
    () => setHeld({ scope, files: readViewed(browserStorage, scope, files) }),
    [scope, files],
  );
  const mark = useCallback(
    (file: string, on: boolean) => {
      keepViewed(browserStorage, scope, file, on);
      setHeld((now) => {
        const next = new Set(now?.scope === scope ? now.files : []);
        if (on) next.add(file);
        else next.delete(file);
        return { scope, files: next };
      });
    },
    [scope],
  );
  return { files: held?.scope === scope ? held.files : null, mark };
}

export function ViewedCheckbox({ file, viewed }: { file: string; viewed: Viewed }) {
  return (
    <label className="viewed-mark">
      <input
        type="checkbox"
        aria-label={`Viewed ${shownPath(file)}`}
        checked={viewed.files?.has(file) ?? false}
        disabled={viewed.files === null}
        onChange={(e) => viewed.mark(file, e.currentTarget.checked)}
      />
      <span className="viewed-mark-text">Viewed</span>
    </label>
  );
}
