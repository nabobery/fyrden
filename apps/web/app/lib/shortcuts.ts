import { useEffect, useRef, useSyncExternalStore } from "react";

// Named for the file finder, whose `t` it first turned off: kept so a choice made then still holds.
const SHORTCUTS_KEY = "fyrden.finder.shortcut";

const listeners = new Set<() => void>();
let kept: boolean | null = null;

function stored(): boolean {
  try {
    return localStorage.getItem(SHORTCUTS_KEY) !== "off";
  } catch {
    return true;
  }
}

function store(on: boolean): void {
  try {
    if (on) localStorage.removeItem(SHORTCUTS_KEY);
    else localStorage.setItem(SHORTCUTS_KEY, "off");
  } catch {
    // Kept for this page only.
  }
  kept = on;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => {
  kept ??= stored();
  return kept;
};

/**
 * Whether the single-key shortcuts (`t`, `w`) are on, and a way to turn them off: WCAG 2.2
 * success criterion 2.1.4 (https://www.w3.org/WAI/WCAG22/Understanding/character-key-shortcuts).
 * Every control showing the choice shows the same one. On until the page has read it.
 */
export function useSingleKeyShortcuts(): readonly [boolean, (on: boolean) => void] {
  return [useSyncExternalStore(subscribe, snapshot, () => true), store];
}

/** Whether typing in `target` means typing: the real target, inside a shadow root too. */
export function isEditable(target: EventTarget | null | undefined): boolean {
  return (
    typeof Element !== "undefined" &&
    target instanceof Element &&
    target.closest(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
    ) !== null
  );
}

export type KeyPress = Pick<
  KeyboardEvent,
  | "key"
  | "repeat"
  | "isComposing"
  | "defaultPrevented"
  | "ctrlKey"
  | "metaKey"
  | "altKey"
  | "shiftKey"
  | "composedPath"
>;

/**
 * Whether `event` is `key` pressed alone as a shortcut: no modifier, not while typing in a
 * field, and not while a dialog is open over the page.
 */
export function isSingleKeyShortcut(
  event: KeyPress,
  key: string,
  page: Pick<Document, "querySelector">,
): boolean {
  if (event.key !== key || event.repeat || event.isComposing || event.defaultPrevented)
    return false;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  if (isEditable(event.composedPath()[0])) return false;
  return page.querySelector("dialog[open]") === null;
}

/** Runs `onPress` when `key` is pressed alone (see `isSingleKeyShortcut`) while the shortcuts are on. */
export function useSingleKeyShortcut(key: string, onPress: () => void): boolean {
  const [on] = useSingleKeyShortcuts();
  const latest = useRef(onPress);
  latest.current = onPress;
  useEffect(() => {
    if (!on) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isSingleKeyShortcut(event, key, document)) return;
      event.preventDefault();
      latest.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [key, on]);
  return on;
}
