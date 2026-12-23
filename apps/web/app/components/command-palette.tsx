import { type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import {
  isPaletteKey,
  type PaletteEntry,
  type PalettePlace,
  paletteEntries,
  paletteMatches,
} from "../lib/command-palette.js";
import { isComposingKey } from "../lib/path-pages.js";
import { useSingleKeyShortcuts } from "../lib/shortcuts.js";
import { CommandIcon } from "./icons.js";
import "./command-palette.css";

const FILE_FINDER = "[data-file-finder-opener]";
const optionId = (i: number) => `command-palette-option-${i}`;

const onApple = () => /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * A modal list of the pages to go to from here, filtered as one types, opened by its header
 * button or Ctrl+K (⌘K on Apple's systems). Without scripts the button is a link to search.
 * The list exists only while the dialog is open.
 */
export function CommandPalette() {
  const params = useParams();
  const navigate = useNavigate();
  const dialog = useRef<HTMLDialogElement>(null);
  const [place, setPlace] = useState<PalettePlace | null>(null);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const [shortcuts, setShortcuts] = useSingleKeyShortcuts();

  const where = { owner: params.owner, repo: params.repo, org: params.org };
  const shown = place ? paletteMatches(paletteEntries(place), query, place) : [];
  const kept = shown.findIndex((entry) => entry.id === chosen);
  const active = kept >= 0 ? kept : shown.length > 0 ? 0 : -1;

  function open(): void {
    if (dialog.current?.open || document.querySelector("dialog[open]")) return;
    setQuery("");
    setChosen(null);
    setPlace({ ...where, fileFinder: document.querySelector(FILE_FINDER) !== null });
  }

  function close(): void {
    dialog.current?.close();
  }

  useEffect(() => {
    const box = dialog.current;
    if (place && box && !box.open) box.showModal();
  }, [place]);

  const toggle = useRef(open);
  toggle.current = () => (dialog.current?.open ? close() : open());
  useEffect(() => {
    const apple = onApple();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !isPaletteKey(event, apple)) return;
      const other = document.querySelector("dialog[open]");
      if (other && other !== dialog.current) return;
      event.preventDefault();
      toggle.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the option to show is `active`'s
  useEffect(() => {
    if (active >= 0)
      document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" });
  }, [active, query]);

  function go(entry: PaletteEntry): void {
    close();
    const finder = entry.opensFileFinder && document.querySelector<HTMLElement>(FILE_FINDER);
    if (finder) finder.click();
    else void navigate(entry.to);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (isComposingKey(event.nativeEvent)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (shown.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setChosen(shown[(active + step + shown.length) % shown.length]?.id ?? null);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const entry = shown[active];
      if (entry) go(entry);
    }
  }

  function onOpenerClick(event: MouseEvent<HTMLAnchorElement>): void {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    open();
  }

  return (
    <>
      <a
        className="site-palette"
        href="/search"
        onClick={onOpenerClick}
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+K Meta+K"
        title="Go to (Ctrl+K or ⌘K)"
      >
        <CommandIcon />
        <span className="visually-hidden">Go to a page</span>
      </a>
      {place && (
        // A press on the backdrop lands on the dialog itself: its content fills it to the edge.
        // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it, as every modal dialog
        <dialog
          ref={dialog}
          className="command-palette"
          aria-labelledby="command-palette-title"
          onClose={() => {
            // The event comes later: by then the palette may have opened again.
            if (!dialog.current?.open) setPlace(null);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div className="command-palette-body">
            <h2 id="command-palette-title" className="visually-hidden">
              Go to a page
            </h2>
            <label htmlFor="command-palette-input" className="visually-hidden">
              Page or search
            </label>
            <input
              id="command-palette-input"
              type="text"
              role="combobox"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Go to a page, or search…"
              aria-autocomplete="list"
              aria-expanded={shown.length > 0}
              aria-controls="command-palette-list"
              aria-activedescendant={active >= 0 ? optionId(active) : undefined}
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setChosen(null);
              }}
              onKeyDown={onKeyDown}
            />
            <p role="status" className="visually-hidden">
              {query.trim() === ""
                ? ""
                : `${shown.length} ${shown.length === 1 ? "choice" : "choices"}`}
            </p>
            {/* Out of the tab order: a press anywhere on it leaves focus in the input. */}
            <div
              id="command-palette-list"
              role="listbox"
              aria-label="Pages"
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
            >
              {shown.map((entry, i) => (
                // biome-ignore lint/a11y/useKeyWithClickEvents: the combobox's input takes the keys
                // biome-ignore lint/a11y/useFocusableInteractive: focus stays in the input, by `aria-activedescendant`
                <div
                  key={entry.id}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === active}
                  onClick={() => go(entry)}
                >
                  <span className="command-palette-label">{entry.label}</span>
                  <span className="command-palette-group">{entry.group}</span>
                </div>
              ))}
            </div>
            <div className="command-palette-foot">
              <label>
                <input
                  type="checkbox"
                  checked={shortcuts}
                  onChange={(event) => setShortcuts(event.currentTarget.checked)}
                />{" "}
                Use the <kbd>t</kbd> (go to file) and <kbd>w</kbd> (switch branch) shortcuts
              </label>
              <button type="button" onClick={close}>
                Close
              </button>
            </div>
          </div>
        </dialog>
      )}
    </>
  );
}
