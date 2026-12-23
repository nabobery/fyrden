import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { branchesPage, tagsPage } from "../lib/ref-pages.js";
import { useSingleKeyShortcut } from "../lib/shortcuts.js";
import { useMenuDetails } from "../lib/use-menu-details.js";
import { BranchIcon, ChevronDownIcon, TagIcon } from "./icons.js";
import "./ref-switcher.css";

export type RefChoices = {
  readonly branches: readonly string[];
  readonly tags: readonly string[];
  readonly moreBranches: boolean;
  readonly moreTags: boolean;
};

const FULL_SHA = /^[0-9a-f]{40}$/;
const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

type Kind = "Branch" | "Tag" | "Commit" | "Ref";

/**
 * Where the API reads `current` (`apps/api/src/git/resolve-ref.ts`): a commit id, else the
 * first of the branch, the tag, and the full ref of that name that exists. A tag, by the name
 * as written, when only tags are left to try; a plain "Ref" when the lists can't settle whether
 * it is a branch: one of them is past its first page, or they couldn't be read.
 */
function placeOf(
  current: string,
  choices: RefChoices | null,
  defaultBranch: string | null,
): { kind: Kind; name: string } {
  if (FULL_SHA.test(current)) return { kind: "Commit", name: current.slice(0, 7) };
  const isBranch = (name: string) =>
    name === defaultBranch || choices?.branches.includes(name)
      ? true
      : choices && !choices.moreBranches
        ? false
        : null;
  const isTag = (name: string) =>
    choices?.tags.includes(name) ? true : choices && !choices.moreTags ? false : null;
  const tried: [Kind, string][] = [
    ["Branch", current],
    ["Tag", current],
  ];
  if (current.startsWith(HEADS)) tried.push(["Branch", current.slice(HEADS.length)]);
  else if (current.startsWith(TAGS)) tried.push(["Tag", current.slice(TAGS.length)]);
  for (const [at, [kind, name]] of tried.entries()) {
    const found = kind === "Branch" ? isBranch(name) : isTag(name);
    if (found === null)
      return tried.slice(at).every(([left]) => left === "Tag")
        ? { kind: "Tag", name: current }
        : { kind: "Ref", name: current };
    if (found) return { kind, name };
  }
  return { kind: "Ref", name: current };
}

/** The API reads a commit id before a branch, and a branch before a tag. */
export const branchRef = (name: string) => (FULL_SHA.test(name) ? `${HEADS}${name}` : name);
export const tagRef = (name: string) => `${TAGS}${name}`;

/** The branch a write to `current` goes to, or null unless `current` is known to be one. */
export function branchOf(
  current: string,
  choices: RefChoices | null,
  defaultBranch: string | null,
): string | null {
  const place = placeOf(current, choices, defaultBranch);
  return place.kind === "Branch" ? place.name : null;
}

function RefList({
  label,
  names,
  more,
  isCurrent,
  hrefOf,
  icon,
  filtering,
  allHref,
}: {
  label: "Branches" | "Tags";
  names: readonly string[];
  more: boolean;
  isCurrent: (name: string) => boolean;
  hrefOf: (name: string) => string;
  icon: ReactNode;
  filtering: boolean;
  allHref: string;
}) {
  const heading = useId();
  return (
    <section className="ref-switcher-group" aria-labelledby={heading}>
      <h3 id={heading}>{label}</h3>
      {names.length === 0 ? (
        <p className="muted">
          {filtering ? `No ${label.toLowerCase()} match.` : `No ${label.toLowerCase()}.`}
        </p>
      ) : (
        // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
        <ul role="list">
          {names.map((name) => (
            <li key={name}>
              <Link to={hrefOf(name)} aria-current={isCurrent(name) ? "page" : undefined}>
                {icon}
                <code>{name}</code>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {more && (
        <p className="muted">{`Only the first ${names.length} ${label.toLowerCase()} are listed.`}</p>
      )}
      <Link className="ref-switcher-all" to={allHref}>
        {`View all ${label.toLowerCase()}`}
      </Link>
    </section>
  );
}

function RefMenu({
  place,
  named,
  choices,
  hrefOf,
  owner,
  repo,
}: {
  place: { kind: Kind; name: string };
  named: ReactNode;
  choices: RefChoices;
  hrefOf: (ref: string) => string;
  owner: string;
  repo: string;
}) {
  const menu = useMenuDetails();
  const [hydrated, setHydrated] = useState(false);
  const [filter, setFilter] = useState("");
  const filterBox = useRef<HTMLInputElement>(null);
  useEffect(() => setHydrated(true), []);
  const shortcut = useSingleKeyShortcut("w", () => {
    if (!menu.current) return;
    const toolbar = menu.current.closest(".repo-toolbar, .code-toolbar");
    for (const other of toolbar?.querySelectorAll("details[open]") ?? [])
      if (other !== menu.current) (other as HTMLDetailsElement).open = false;
    menu.current.open = true;
    filterBox.current?.focus();
  });
  const wanted = filter.trim().toLowerCase();
  const matching = (names: readonly string[]) =>
    wanted === "" ? names : names.filter((name) => name.toLowerCase().includes(wanted));
  return (
    <details ref={menu} className="ref-switcher">
      <summary className="repo-branch" aria-keyshortcuts={shortcut ? "w" : undefined}>
        {named}
        <span className="visually-hidden">: switch branch or tag</span>
        <ChevronDownIcon className="disclosure-chevron ref-switcher-chevron" />
      </summary>
      <div className="ref-switcher-panel">
        {hydrated && (
          <input
            ref={filterBox}
            type="search"
            className="ref-switcher-filter"
            aria-label="Find a branch or tag"
            placeholder="Find a branch or tag"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        )}
        <RefList
          label="Branches"
          names={matching(choices.branches)}
          more={wanted === "" && choices.moreBranches}
          filtering={wanted !== ""}
          isCurrent={(name) => place.kind === "Branch" && name === place.name}
          hrefOf={(name) => hrefOf(branchRef(name))}
          icon={<BranchIcon />}
          allHref={branchesPage(owner, repo)}
        />
        <RefList
          label="Tags"
          names={matching(choices.tags)}
          more={wanted === "" && choices.moreTags}
          filtering={wanted !== ""}
          isCurrent={(name) => place.kind === "Tag" && name === place.name}
          hrefOf={(name) => hrefOf(tagRef(name))}
          icon={<TagIcon />}
          allHref={tagsPage(owner, repo)}
        />
      </div>
    </details>
  );
}

/**
 * The ref a code page shows, and a menu of the repository's branches and tags that opens it
 * at another (`hrefOf`): a native `<details>` of plain links, so it works with no script. With
 * no choices (they couldn't be read), the ref alone.
 */
export function RefSwitcher({
  owner,
  repo,
  current,
  choices,
  defaultBranch,
  hrefOf,
}: {
  owner: string;
  repo: string;
  current: string;
  choices: RefChoices | null;
  defaultBranch: string | null;
  hrefOf: (ref: string) => string;
}) {
  const place = placeOf(current, choices, defaultBranch);
  const named = (
    <>
      {place.kind === "Tag" ? <TagIcon /> : <BranchIcon />}
      <span className="ref-switcher-kind">{place.kind}</span>
      <code>{place.name}</code>
    </>
  );
  if (choices === null) return <span className="repo-branch">{named}</span>;
  return (
    <RefMenu
      place={place}
      named={named}
      choices={choices}
      hrefOf={hrefOf}
      owner={owner}
      repo={repo}
    />
  );
}
