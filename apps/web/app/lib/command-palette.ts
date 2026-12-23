import { repoHomePage } from "./ref-pages.js";

export type PaletteGroup = "Repository" | "Organization" | "Site" | "Search";

export interface PaletteEntry {
  readonly id: string;
  readonly label: string;
  readonly group: PaletteGroup;
  readonly to: string;
  /** Opens the page's own "Go to file" instead of going to `to`. */
  readonly opensFileFinder?: true;
}

export interface PalettePlace {
  readonly owner?: string | undefined;
  readonly repo?: string | undefined;
  readonly org?: string | undefined;
  readonly fileFinder: boolean;
}

const SITE: readonly PaletteEntry[] = [
  { id: "site-repositories", label: "Repositories", group: "Site", to: "/" },
  { id: "site-inbox", label: "Inbox", group: "Site", to: "/notifications" },
  { id: "site-agents", label: "Agents", group: "Site", to: "/settings/agents" },
  { id: "site-search", label: "Search", group: "Site", to: "/search" },
  {
    id: "site-organizations",
    label: "Organizations",
    group: "Site",
    to: "/settings/organizations",
  },
  { id: "site-tokens", label: "Tokens", group: "Site", to: "/settings/tokens" },
];

const REPO_PAGES: readonly (readonly [id: string, label: string, path: string])[] = [
  ["code", "Code", ""],
  ["issues", "Issues", "/issues"],
  ["pulls", "Pull requests", "/pulls"],
  ["actions", "Actions", "/actions"],
  ["releases", "Releases", "/releases"],
  ["branches", "Branches", "/branches"],
  ["tags", "Tags", "/tags"],
  ["agents", "Agents", "/agents"],
  ["settings", "Settings", "/settings"],
  ["compare", "Compare", "/compare"],
];

const segment = encodeURIComponent;

/** Where the palette can go from a page: the page's repository or organization first, then the site's. */
export function paletteEntries(place: PalettePlace): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  if (place.owner && place.repo) {
    const base = `/${segment(place.owner)}/${segment(place.repo)}`;
    for (const [id, label, path] of REPO_PAGES)
      entries.push({
        id: `repo-${id}`,
        label,
        group: "Repository",
        to: path === "" ? repoHomePage(place.owner, place.repo) : `${base}${path}`,
      });
    if (place.fileFinder)
      entries.push({
        id: "repo-file",
        label: "Go to file",
        group: "Repository",
        to: base,
        opensFileFinder: true,
      });
  } else if (place.org) {
    entries.push({
      id: "org-overview",
      label: "Overview",
      group: "Organization",
      to: `/${segment(place.org)}`,
    });
  }
  entries.push(...SITE);
  return entries;
}

const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * The entries whose label and group hold every word of `query`, then a search
 * of the site for it (and of the page's repository, on one). Every entry for an empty query.
 */
export function paletteMatches(
  entries: readonly PaletteEntry[],
  query: string,
  place: Pick<PalettePlace, "owner" | "repo">,
): PaletteEntry[] {
  const wanted = words(query);
  if (wanted.length === 0) return [...entries];
  const matching = entries.filter((entry) => {
    const text = `${entry.label} ${entry.group}`.toLowerCase();
    return wanted.every((word) => text.includes(word));
  });
  const typed = query.trim();
  const searches: PaletteEntry[] = [];
  if (place.owner && place.repo)
    searches.push({
      id: "search-repo",
      label: `Search ${place.owner}/${place.repo} for “${typed}”`,
      group: "Search",
      to: `/search?${new URLSearchParams({ q: `repo:${place.owner}/${place.repo} ${typed}` })}`,
    });
  searches.push({
    id: "search-site",
    label: `Search for “${typed}”`,
    group: "Search",
    to: `/search?${new URLSearchParams({ q: typed })}`,
  });
  return [...matching, ...searches];
}

/**
 * Whether `event` is ⌘K on Apple's systems, Ctrl+K elsewhere: the key that opens and closes the
 * palette. Ctrl+K on Apple's systems is left to text fields, where it deletes to the line's end
 * (verified: https://developer.apple.com/library/archive/documentation/Cocoa/Conceptual/EventOverview/TextDefaultsBindings/TextDefaultsBindings.html).
 */
export function isPaletteKey(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat">,
  apple: boolean,
): boolean {
  if (event.key !== "k" && event.key !== "K") return false;
  if (event.altKey || event.shiftKey || event.repeat) return false;
  return apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}
