import { matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import {
  isPaletteKey,
  type PaletteEntry,
  paletteEntries,
  paletteMatches,
} from "../app/lib/command-palette.js";
import { isSingleKeyShortcut, type KeyPress } from "../app/lib/shortcuts.js";
import routes from "../app/routes.js";

const labels = (entries: readonly PaletteEntry[]) => entries.map((e) => e.label);
const SITE = ["Repositories", "Inbox", "Agents", "Search", "Organizations", "Tokens"];

describe("the palette's destinations", () => {
  it("are the site's pages anywhere", () => {
    expect(labels(paletteEntries({ fileFinder: false }))).toEqual(SITE);
  });

  it("are the repository's pages first in a repository, with Go to file where the page has it", () => {
    const entries = paletteEntries({ owner: "ada", repo: "demo", fileFinder: true });
    expect(labels(entries)).toEqual([
      "Code",
      "Issues",
      "Pull requests",
      "Actions",
      "Releases",
      "Branches",
      "Tags",
      "Agents",
      "Settings",
      "Compare",
      "Go to file",
      ...SITE,
    ]);
    expect(entries.find((e) => e.label === "Go to file")).toMatchObject({ opensFileFinder: true });
    expect(labels(paletteEntries({ owner: "ada", repo: "demo", fileFinder: false }))).not.toContain(
      "Go to file",
    );
  });

  it("are each a page of the site", () => {
    const entries = [
      ...paletteEntries({ owner: "ada", repo: "demo", fileFinder: true }),
      ...paletteEntries({ org: "acme", fileFinder: false }),
    ];
    for (const { to } of entries) {
      const found = matchRoutes(routes as never, to.split("?")[0] ?? to)?.at(-1)?.route as
        | { file?: string }
        | undefined;
      expect(found?.file, to).toBeDefined();
      if (to !== "/acme") expect(found?.file, to).not.toBe("routes/org.tsx");
    }
  });

  it("go to a repository named _ or ending .data by its own page", () => {
    expect(paletteEntries({ owner: "ada", repo: "_", fileFinder: false })[0]?.to).toBe("/ada/%5F");
    expect(paletteEntries({ owner: "ada", repo: "x.data", fileFinder: false })[0]?.to).toBe(
      "/ada/x%2Edata",
    );
  });

  it("encode the names they are built from", () => {
    const entries = paletteEntries({ owner: "a b", repo: "c/d", fileFinder: false });
    expect(entries[0]?.to).toBe("/a%20b/c%2Fd");
    expect(paletteEntries({ org: "acme", fileFinder: false })[0]).toMatchObject({
      label: "Overview",
      group: "Organization",
      to: "/acme",
    });
  });
});

describe("the palette's matches", () => {
  const inRepo = { owner: "ada", repo: "demo" };
  const entries = paletteEntries({ ...inRepo, fileFinder: true });

  it("are every destination for an empty query, with no search", () => {
    expect(paletteMatches(entries, "  ", inRepo)).toEqual(entries);
  });

  it("are those holding every word, ignoring case, then searches for the words typed", () => {
    const found = paletteMatches(entries, "PULL req", inRepo);
    expect(labels(found)).toEqual([
      "Pull requests",
      "Search ada/demo for “PULL req”",
      "Search for “PULL req”",
    ]);
    expect(found.at(-2)?.to).toBe(`/search?q=repo%3Aada%2Fdemo+PULL+req`);
    expect(found.at(-1)?.to).toBe(`/search?q=PULL+req`);
    expect(labels(paletteMatches(entries, "site agents", inRepo))).toEqual([
      "Agents",
      "Search ada/demo for “site agents”",
      "Search for “site agents”",
    ]);
  });

  it("are the site search alone outside a repository when nothing else matches", () => {
    const found = paletteMatches(paletteEntries({ fileFinder: false }), "zebra", {});
    expect(found).toEqual([
      { id: "search-site", label: "Search for “zebra”", group: "Search", to: "/search?q=zebra" },
    ]);
  });
});

const press = (key: string, more: Partial<KeyPress> = {}): KeyPress => ({
  key,
  repeat: false,
  isComposing: false,
  defaultPrevented: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  composedPath: () => [],
  ...more,
});
const page = (dialogOpen = false) => ({
  querySelector: (selector: string) => (selector === "dialog[open]" && dialogOpen ? {} : null),
});

describe("the palette's key", () => {
  it("is ⌘K on Apple's systems and Ctrl+K elsewhere, either case", () => {
    expect(isPaletteKey(press("k", { metaKey: true }), true)).toBe(true);
    expect(isPaletteKey(press("K", { metaKey: true }), true)).toBe(true);
    expect(isPaletteKey(press("k", { ctrlKey: true }), true)).toBe(false);
    expect(isPaletteKey(press("k", { ctrlKey: true }), false)).toBe(true);
    expect(isPaletteKey(press("k", { metaKey: true }), false)).toBe(false);
  });

  it("is not with another modifier, held down, or another key", () => {
    for (const more of [{ shiftKey: true }, { altKey: true }, { repeat: true }])
      expect(
        isPaletteKey(press("k", { ctrlKey: true, ...more }), false),
        JSON.stringify(more),
      ).toBe(false);
    expect(isPaletteKey(press("j", { ctrlKey: true }), false)).toBe(false);
    expect(isPaletteKey(press("k"), false)).toBe(false);
  });
});

describe("a single-key shortcut", () => {
  it("is its key pressed alone", () => {
    expect(isSingleKeyShortcut(press("t"), "t", page())).toBe(true);
    expect(isSingleKeyShortcut(press("w"), "t", page())).toBe(false);
  });

  it("is not with any modifier, held, composing, or already handled", () => {
    for (const more of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
      { repeat: true },
      { isComposing: true },
      { defaultPrevented: true },
    ])
      expect(isSingleKeyShortcut(press("w", more), "w", page()), JSON.stringify(more)).toBe(false);
  });

  it("is not while a dialog is open", () => {
    expect(isSingleKeyShortcut(press("w"), "w", page(true))).toBe(false);
  });
});
