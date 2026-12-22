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

function kindOf(current: string, choices: RefChoices | null): "Branch" | "Tag" | "Commit" {
  if (choices?.tags.includes(current) && !choices.branches.includes(current)) return "Tag";
  if (FULL_SHA.test(current) && !choices?.branches.includes(current)) return "Commit";
  return "Branch";
}

function RefList({
  label,
  names,
  more,
  current,
  hrefOf,
  icon,
  filtering,
}: {
  label: "Branches" | "Tags";
  names: readonly string[];
  more: boolean;
  current: string;
  hrefOf: (ref: string) => string;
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
              <Link to={hrefOf(name)} aria-current={name === current ? "page" : undefined}>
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
  const menu = useMenuDetails();
  const [hydrated, setHydrated] = useState(false);
  const [filter, setFilter] = useState("");
  useEffect(() => setHydrated(true), []);
  const kind = kindOf(current, choices);
  const shown = kind === "Commit" ? current.slice(0, 7) : current;
  const named = (
    <>
      {kind === "Tag" ? <TagIcon /> : <BranchIcon />}
      <span className="ref-switcher-kind">{kind}</span>
      <code>{shown}</code>
    </>
  );
  if (choices === null) return <span className="repo-branch">{named}</span>;
  const wanted = filter.trim().toLowerCase();
  const matching = (names: readonly string[]) =>
    wanted === "" ? names : names.filter((name) => name.toLowerCase().includes(wanted));
  const branches = matching(choices.branches);
  const tags = matching(choices.tags);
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
          names={branches}
          more={wanted === "" && choices.moreBranches}
          filtering={wanted !== ""}
          current={current}
          hrefOf={hrefOf}
          icon={<BranchIcon />}
        />
        <RefList
          label="Tags"
          names={tags}
          more={wanted === "" && choices.moreTags}
          filtering={wanted !== ""}
          current={current}
          hrefOf={hrefOf}
          icon={<TagIcon />}
        />
      </div>
    </details>
  );
}
