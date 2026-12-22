import { useEffect, useRef } from "react";
import { useLocation } from "react-router";

/**
 * A `<details>` menu's ref: open without a script, and with one closed on Escape (focus back
 * on its summary), a press outside it, a link in it followed and any change of page.
 */
export function useMenuDetails() {
  const menu = useRef<HTMLDetailsElement>(null);
  const { pathname, search } = useLocation();
  const at = `${pathname}${search}`;
  const shownAt = useRef(at);

  useEffect(() => {
    if (shownAt.current === at) return;
    shownAt.current = at;
    if (menu.current) menu.current.open = false;
  }, [at]);

  useEffect(() => {
    const details = menu.current;
    if (!details) return;
    const closeOutside = (event: PointerEvent) => {
      if (details.open && !details.contains(event.target as Node)) details.open = false;
    };
    const closeFollowed = (event: MouseEvent) => {
      const link = (event.target as Element).closest?.("a");
      if (details.open && link && !link.closest("summary")) details.open = false;
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (!details.open || document.querySelector("dialog[open]")) return;
      const focusInside = details.contains(document.activeElement);
      details.open = false;
      if (focusInside) details.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", closeOutside);
    details.addEventListener("click", closeFollowed);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      details.removeEventListener("click", closeFollowed);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, []);

  return menu;
}
