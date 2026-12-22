import { type ReactNode, useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { useMenuDetails } from "../lib/use-menu-details.js";
import { BranchIcon, ChevronDownIcon, TagIcon } from "./icons.js";
import "./ref-switcher.css";

export type RefChoices = {
  readonly branches: readonly string[];
  readonly tags: readonly string[];
  readonly moreBranches: boolean;
  readonly moreTags: boolean;
};

const FULL_SHA = /^[0-9a-f]{40}$/i;
const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

type Kind = "Branch" | "Tag" | "Commit";

/**
 * What `current` names, as the API resolves it: a branch before a tag of the same name, so a
 * tag that shares a branch's name is reached by its full name.
 */
function placeOf(current: string, choices: RefChoices | null): { kind: Kind; name: string } {
  if (current.startsWith(TAGS)) return { kind: "Tag", name: current.slice(TAGS.length) };
  if (current.startsWith(HEADS)) return { kind: "Branch", name: current.slice(HEADS.length) };
  const branch = choices?.branches.includes(current) ?? false;
  if (!branch && choices?.tags.includes(current)) return { kind: "Tag", name: current };
  if (!branch && FULL_SHA.test(current)) return { kind: "Commit", name: current.slice(0, 7) };
  return { kind: "Branch", name: current };
}

/** The ref a tag's link names: its full name when a branch shares it. */
const tagRef = (name: string, choices: RefChoices) =>
  choices.branches.includes(name) ? `${TAGS}${name}` : name;

function RefList({
  label,
  names,
  more,
  isCurrent,
  hrefOf,
  icon,
  filtering,
}: {
  label: "Branches" | "Tags";
  names: readonly string[];
  more: boolean;
  isCurrent: (name: string) => boolean;
  hrefOf: (name: string) => string;
  icon: ReactNode;
  filtering: boolean;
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
    </section>
  );
}

function RefMenu({
  place,
  named,
  choices,
  hrefOf,
}: {
  place: { kind: Kind; name: string };
  named: ReactNode;
  choices: RefChoices;
  hrefOf: (ref: string) => string;
}) {
  const menu = useMenuDetails();
  const [hydrated, setHydrated] = useState(false);
  const [filter, setFilter] = useState("");
  useEffect(() => setHydrated(true), []);
  const wanted = filter.trim().toLowerCase();
  const matching = (names: readonly string[]) =>
    wanted === "" ? names : names.filter((name) => name.toLowerCase().includes(wanted));
  return (
    <details ref={menu} className="ref-switcher">
      <summary className="repo-branch">
        {named}
        <span className="visually-hidden">: switch branch or tag</span>
        <ChevronDownIcon className="disclosure-chevron ref-switcher-chevron" />
      </summary>
      <div className="ref-switcher-panel">
        {hydrated && (
          <input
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
          hrefOf={hrefOf}
          icon={<BranchIcon />}
        />
        <RefList
          label="Tags"
          names={matching(choices.tags)}
          more={wanted === "" && choices.moreTags}
          filtering={wanted !== ""}
          isCurrent={(name) => place.kind === "Tag" && name === place.name}
          hrefOf={(name) => hrefOf(tagRef(name, choices))}
          icon={<TagIcon />}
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
  current,
  choices,
  hrefOf,
}: {
  current: string;
  choices: RefChoices | null;
  hrefOf: (ref: string) => string;
}) {
  const place = placeOf(current, choices);
  const named = (
    <>
      {place.kind === "Tag" ? <TagIcon /> : <BranchIcon />}
      <span className="ref-switcher-kind">{place.kind}</span>
      <code>{place.name}</code>
    </>
  );
  if (choices === null) return <span className="repo-branch">{named}</span>;
  return <RefMenu place={place} named={named} choices={choices} hrefOf={hrefOf} />;
}
