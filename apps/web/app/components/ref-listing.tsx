import { useEffect, useRef } from "react";
import { Form, Link, useNavigation } from "react-router";
import { commitPage, comparePage, shortSha } from "../lib/commits.js";
import { branchesPage, tagsPage, treePage } from "../lib/ref-pages.js";
import type { RefDeletion, RefKind, RefRow, RefsPage } from "../lib/ref-pages.server.js";
import { FilterTabs } from "./filter-tabs.js";
import { BranchIcon, LockIcon, TagIcon } from "./icons.js";
import { Message } from "./message.js";
import { Pager } from "./pager.js";
import { branchRef, tagRef } from "./ref-switcher.js";
import { RepoHeader } from "./repo-header.js";
import { RuledList, RuledRow } from "./ruled-list.js";
import "./ref-listing.css";

const NOUN: Record<RefKind, string> = { branches: "branch", tags: "tag" };

function DeleteRef({
  kind,
  ref,
  viewer,
  busy,
}: {
  kind: RefKind;
  ref: RefRow;
  viewer: string;
  busy: boolean;
}) {
  const noun = NOUN[kind];
  return (
    <details className="ref-delete">
      <summary>
        Delete<span className="visually-hidden">{` ${noun} ${ref.name}`}</span>
      </summary>
      <Form method="post" className="ref-delete-form">
        <input type="hidden" name="viewer" value={viewer} />
        <input type="hidden" name="name" value={ref.name} />
        {ref.deleteKey !== undefined && <input type="hidden" name="op_key" value={ref.deleteKey} />}
        <p className="muted">It can be brought back only by pushing it again.</p>
        <button type="submit" className="danger" disabled={busy}>
          {`Delete ${noun} `}
          <code>{ref.name}</code>
        </button>
      </Form>
    </details>
  );
}

function Outcome({ kind, outcome }: { kind: RefKind; outcome: RefDeletion | undefined }) {
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (outcome) region.current?.focus();
  }, [outcome]);
  if (!outcome) return null;
  const noun = NOUN[kind] === "branch" ? "Branch" : "Tag";
  return (
    <div ref={region} tabIndex={-1}>
      {"deleted" in outcome ? (
        <Message tone="success">{`${noun} ${outcome.deleted} deleted.`}</Message>
      ) : "deleting" in outcome ? (
        <Message tone="info">
          {`${noun} ${outcome.deleting} is being deleted: reload to see whether it is gone.`}
        </Message>
      ) : (
        <Message tone="error">{`${noun} ${outcome.name} was not deleted: ${outcome.error}`}</Message>
      )}
    </div>
  );
}

export function RefListing({
  kind,
  page,
  outcome,
}: {
  kind: RefKind;
  page: RefsPage;
  outcome?: RefDeletion | undefined;
}) {
  const { repo, refs, pages, deleter } = page;
  const shown =
    outcome && "deleted" in outcome && refs.some((ref) => ref.name === outcome.deleted)
      ? undefined
      : outcome;
  const busy = useNavigation().state !== "idle";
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
      <Outcome kind={kind} outcome={shown} />
      {refs.length === 0 ? (
        <Message tone="info" announce={false}>
          {pages.next
            ? `No ${kind} on this page.`
            : pages.first
              ? `No more ${kind}.`
              : `No ${kind} yet.`}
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
                  {deleter !== null && !isDefault && (
                    <DeleteRef kind={kind} ref={ref} viewer={deleter} busy={busy} />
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
