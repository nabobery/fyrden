import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useParams } from "react-router";
import { isPaletteKey, type PalettePlace } from "../lib/command-palette.js";
import { CommandIcon } from "./icons.js";
import "./command-palette.css";

const onApple = () => /Mac|iPhone|iPad/.test(navigator.platform);
type Dialog = typeof import("./palette-dialog.js").PaletteDialog;

export function CommandPalette() {
  const { owner, repo, org } = useParams();
  const { pathname, search } = useLocation();
  const [apple, setApple] = useState<boolean | null>(null);
  const [Dialog, setDialog] = useState<Dialog | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const nextId = useRef(0);
  const [place, setPlace] = useState<(PalettePlace & { id: number; dismiss: () => void }) | null>(
    null,
  );
  const open = useCallback(() => {
    if (document.querySelector("dialog[open]")) return;
    const fileFinder = document.querySelector("[data-file-finder-opener]") !== null;
    const id = ++nextId.current;
    const dismiss = () => setPlace((current) => (current?.id === id ? null : current));
    setPlace({ id, dismiss, owner, repo, org, fileFinder });
  }, [owner, repo, org]);
  useEffect(() => {
    if (!place || Dialog) return;
    let cancelled = false;
    void import("./palette-dialog.js")
      .then(({ PaletteDialog }) => {
        if (!cancelled) setDialog(() => PaletteDialog);
      })
      .catch(() => {
        if (cancelled) return;
        place.dismiss();
        form.current?.requestSubmit();
      });
    return () => {
      cancelled = true;
    };
  }, [place, Dialog]);
  useEffect(() => {
    const onThis = onApple();
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !isPaletteKey(event, onThis)) return;
      const other = document.querySelector("dialog[open]");
      if (other && !other.matches(".command-palette")) return;
      event.preventDefault();
      if (other instanceof HTMLDialogElement) other.close();
      else if (place && !Dialog) place.dismiss();
      else open();
    };
    document.addEventListener("keydown", onKey);
    setApple(onThis);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, place, Dialog]);
  const at = pathname + search;
  const [shownAt, setShownAt] = useState(at);
  if (shownAt !== at) {
    setShownAt(at);
    setPlace(null);
  }
  return (
    <>
      <form ref={form} method="get" action="/search" className="site-palette-form">
        <button
          type="submit"
          className="site-palette"
          onClick={(event) => {
            event.preventDefault();
            open();
          }}
          aria-haspopup="dialog"
          aria-keyshortcuts={apple === null ? undefined : apple ? "Meta+K" : "Control+K"}
          title={apple === null ? undefined : apple ? "Go to a page (⌘K)" : "Go to a page (Ctrl+K)"}
        >
          <CommandIcon />
          <span className="visually-hidden">Go to a page</span>
        </button>
      </form>

      {place && Dialog && <Dialog key={place.id} place={place} dismiss={place.dismiss} />}
    </>
  );
}
