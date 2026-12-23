import { Link } from "react-router";
import { commitPage, comparePage, shortSha } from "../lib/commits.js";
import { branchesPage, tagsPage, treePage } from "../lib/ref-pages.js";
import type { RefsPage } from "../lib/ref-pages.server.js";
import { FilterTabs } from "./filter-tabs.js";
import { BranchIcon, LockIcon, TagIcon } from "./icons.js";
import { Message } from "./message.js";
import { Pager } from "./pager.js";
import { branchRef, tagRef } from "./ref-switcher.js";
import { RepoHeader } from "./repo-header.js";
import { RuledList, RuledRow } from "./ruled-list.js";
import "./ref-listing.css";

type Kind = "branches" | "tags";

/** The repository's branches or tags, a page at a time, each linked to its files, commit and a comparison. */
export function RefListing({ kind, page }: { kind: Kind; page: RefsPage }) {
  const { repo, refs, pages } = page;
  const label = kind === "branches" ? "Branches" : "Tags";
  const refOf = kind === "branches" ? branchRef : tagRef;
  const defaultRef = branchRef(repo.default_branch);
  return (
    <main>
      <RepoHeader repo={repo} active="code" />
      <FilterTabs
        label="Branches and tags"
        tabs={[
          {
            to: branchesPage(repo.owner, repo.name),
            name: "Branches",
            current: kind === "branches",
          },
          { to: tagsPage(repo.owner, repo.name), name: "Tags", current: kind === "tags" },
        ]}
      />
      {refs.length === 0 ? (
        <Message tone="info" announce={false}>
          {pages.first ? `No more ${kind}.` : `No ${kind} yet.`}
        </Message>
      ) : (
        <div className="ref-listing">
          <RuledList label={label}>
            {refs.map((ref) => {
              const isDefault = kind === "branches" && ref.name === repo.default_branch;
              const at = refOf(ref.name);
              const compare =
                kind === "branches"
                  ? isDefault
                    ? null
                    : comparePage(repo.owner, repo.name, defaultRef, at)
                  : comparePage(repo.owner, repo.name, at, defaultRef);
              return (
                <RuledRow
                  key={ref.name}
                  icon={kind === "branches" ? <BranchIcon /> : <TagIcon />}
                  meta={
                    <Link
                      className="ref-listing-sha"
                      to={commitPage(repo.owner, repo.name, ref.sha)}
                    >
                      <span className="visually-hidden">{`${ref.name}: commit `}</span>
                      <code>{shortSha(ref.sha)}</code>
                    </Link>
                  }
                >
                  <span className="ref-listing-name">
                    <Link className="ruled-row-title" to={treePage(repo.owner, repo.name, at)}>
                      <code>{ref.name}</code>
                    </Link>
                    {isDefault && <span className="ref-badge">Default</span>}
                    {ref.protected && (
                      <span className="ref-badge">
                        <LockIcon />
                        Protected
                      </span>
                    )}
                  </span>
                  {compare && (
                    <span className="ruled-row-detail">
                      <Link className="ref-listing-compare" to={compare}>
                        {kind === "branches" ? (
                          <>
                            Compare with <code>{repo.default_branch}</code>
                          </>
                        ) : (
                          <>
                            Changes on <code>{repo.default_branch}</code> since this tag
                          </>
                        )}
                        <span className="visually-hidden">{`: ${ref.name}`}</span>
                      </Link>
                    </span>
                  )}
                </RuledRow>
              );
            })}
          </RuledList>
        </div>
      )}
      <Pager links={pages} label={label} />
    </main>
  );
}
