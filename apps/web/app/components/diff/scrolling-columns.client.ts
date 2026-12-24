/** The renderer's shadow root draws its scrolling code columns unnamed and out of tab order. */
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
