/**
 * Makes each of the renderer's scrolling code columns a named region the keyboard can reach and
 * scroll (WCAG 2.1.1): the renderer draws them in its shadow root with neither.
 */
export function nameScrollingColumns(
  host: HTMLElement,
  nameOf: (code: HTMLElement) => string | undefined,
): void {
  for (const code of host.shadowRoot?.querySelectorAll<HTMLElement>("code[data-code]") ?? []) {
    const name = nameOf(code);
    if (name === undefined) continue;
    code.tabIndex = 0;
    code.setAttribute("role", "region");
    code.setAttribute("aria-label", name);
  }
}
