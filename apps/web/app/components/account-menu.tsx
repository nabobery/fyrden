import { type ReactNode, useEffect, useRef } from "react";
import { NavLink, useLocation } from "react-router";
import { ChevronDownIcon } from "./icons.js";
import { Identity } from "./identity.js";

/**
 * The signed-in person's links, `children` (the colour scheme control) and Sign out, behind
 * their handle: a native `<details>`, so it works without a script.
 */
export function AccountMenu({ handle, children }: { handle: string; children: ReactNode }) {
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
      if (details.open && (event.target as Element).closest?.(".account-menu-panel a"))
        details.open = false;
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (!details.open || document.querySelector("dialog[open]")) return;
      const focusInside = details.contains(document.activeElement);
      details.open = false;
      if (focusInside) details.querySelector("summary")?.focus();
    };
    const closeLeft = (event: FocusEvent) => {
      const to = event.relatedTarget;
      if (details.open && to instanceof Node && !details.contains(to)) details.open = false;
    };
    document.addEventListener("pointerdown", closeOutside);
    details.addEventListener("click", closeFollowed);
    details.addEventListener("focusout", closeLeft);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      details.removeEventListener("click", closeFollowed);
      details.removeEventListener("focusout", closeLeft);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, []);

  return (
    <details ref={menu} className="account-menu">
      <summary>
        <span className="visually-hidden">Account: </span>
        <Identity kind="human" handle={handle} />
        <ChevronDownIcon className="account-menu-chevron disclosure-chevron" />
      </summary>
      <div className="account-menu-panel">
        <nav aria-label="Account">
          <NavLink to="/settings/tokens">Tokens</NavLink>
          <NavLink to="/settings/organizations">Organizations</NavLink>
          <NavLink to="/settings/notifications">Notifications</NavLink>
        </nav>
        {children}
        <form method="post" action="/sign-out" className="account-menu-sign-out">
          <button type="submit">Sign out</button>
        </form>
      </div>
    </details>
  );
}
