import { MAX_PULL_TITLE_LENGTH } from "@fyrden/domain";
import { data, Form, Link, redirect, useActionData, useNavigation } from "react-router";
import { ChangedFiles } from "../components/changed-files.js";
import { CommitTime, VerificationBadge } from "../components/commit-facts.js";
import { Message } from "../components/message.js";
import { RepoHeader } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import {
  type ApiResult,
  apiCall,
  apiGet,
  assertSameOrigin,
  readForm,
  signInUrl,
} from "../lib/api.server.js";
import {
  basehead,
  type CompareFilesPage,
  type Comparison,
  commitPage,
  comparePage,
  compareSpecOf,
  messageParts,
  pickedComparePage,
  refText,
  shortSha,
} from "../lib/commits.js";
import { changedFilesPage, FILE_TOO_LARGE } from "../lib/commits.server.js";
import { countOf } from "../lib/counts.js";
import { type PageLinks, pageLinks } from "../lib/pages.js";
import {
  field,
  type PullRequest,
  problemCode,
  problemDetail,
  pullPage,
  rawField,
  repoApiPath,
} from "../lib/pulls.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.compare";
import "./repo.compare.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Compare changes · ${params.owner}/${params.repo} · Fyrden` }];
}

export type CompareFiles =
  | { readonly state: "listed"; readonly page: CompareFilesPage; readonly pages: PageLinks }
  | { readonly state: "none" }
  | { readonly state: "stale-cursor" }
  | { readonly state: "refused"; readonly detail: string };

export type Compared =
  | { readonly state: "none" }
  | { readonly state: "fork" }
  | { readonly state: "refused"; readonly detail: string }
  | {
      readonly state: "compared";
      readonly comparison: Comparison;
      readonly files: CompareFiles;
    };

function filesOf(
  listed: ApiResult<CompareFilesPage> | "too-large" | null,
  url: URL,
  comparison: Comparison,
): CompareFiles {
  const mergeBase = comparison.merge_base_commit;
  if (comparison.ahead_by === 0 || mergeBase === null) return { state: "none" };
  if (listed === null) return { state: "refused", detail: "The changed files can't be listed." };
  if (listed === "too-large") return { state: "refused", detail: FILE_TOO_LARGE };
  if (listed.status === 200) {
    const page = listed.body;
    const sameComparison =
      page.base_sha === comparison.base_commit.sha &&
      page.merge_base_sha === mergeBase.sha &&
      page.head_sha === comparison.commits.at(-1)?.sha;
    if (sameComparison)
      return { state: "listed", page, pages: pageLinks(url, "cursor", page.next_cursor) };
    if (url.searchParams.has("cursor")) return { state: "stale-cursor" };
    return { state: "refused", detail: "A branch moved while this page loaded: reload it." };
  }
  if (listed.status === 422 && problemCode(listed.body) === "invalid_cursor")
    return { state: "stale-cursor" };
  return {
    state: "refused",
    detail: problemDetail(listed.body, "The changed files can't be listed."),
  };
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const api = repoApiPath(params.owner, params.repo);
  const spec = compareSpecOf(request);
  if (spec === null && refText(url.searchParams.get("head")) !== "")
    throw redirect(pickedComparePage(params.owner, params.repo, url.searchParams));
  const branchesRead = apiCall<{ branches: { name: string }[] }>(
    context,
    request,
    "GET",
    `${api}/branches?per_page=100`,
  ).catch(() => null);
  const repo = await apiGet<Repo>(context, request, api);
  const base = spec?.base ?? (refText(url.searchParams.get("base")) || repo.default_branch);
  const head = spec?.head ?? "";
  const shared = async (compared: Compared) => {
    const branches = await branchesRead;
    return {
      repo,
      base,
      head,
      compared,
      branches: branches?.status === 200 ? branches.body.branches.map((b) => b.name) : [],
      now: Date.now(),
    };
  };
  if (spec === null) return shared({ state: "none" });
  if (head.includes(":")) return shared({ state: "fork" });
  const at = `${api}/compare/${basehead(base, head)}`;
  const [compared, listed] = await Promise.all([
    apiCall<Comparison>(context, request, "GET", at).catch(() => null),
    changedFilesPage<CompareFilesPage>(
      context,
      request,
      `${at}/files`,
      url.searchParams.get("cursor"),
    ),
  ]);
  if (compared?.status === 401 || (typeof listed === "object" && listed?.status === 401))
    throw redirect(signInUrl(request));
  if (compared === null)
    return data(await shared({ state: "refused", detail: "These can't be compared just now." }), {
      status: 502,
    });
  if (compared.status !== 200)
    return data(
      await shared({
        state: "refused",
        detail: problemDetail(compared.body, "These can't be compared."),
      }),
      { status: compared.status < 500 ? compared.status : 502 },
    );
  return shared({
    state: "compared",
    comparison: compared.body,
    files: filesOf(listed, url, compared.body),
  });
}

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  const submitted = {
    base: rawField(form, "base"),
    head: rawField(form, "head"),
    head_repo: rawField(form, "head_repo"),
    title: rawField(form, "title"),
    body: rawField(form, "body"),
    draft: form.get("draft") === "on",
    maintainer_can_modify: form.get("maintainer_can_modify") === "on",
  };
  const head = refText(submitted.head);
  const headRepo = refText(submitted.head_repo);
  const { body } = submitted;
  const forked = head.includes(":");
  const made = await apiCall<PullRequest>(
    context,
    request,
    "POST",
    `${repoApiPath(params.owner, params.repo)}/pulls`,
    {
      title: field(form, "title"),
      ...(body.trim() && { body }),
      head,
      base: refText(submitted.base),
      draft: submitted.draft,
      // Only meaningful for a head in a fork (the API keeps it false otherwise).
      ...(forked && { maintainer_can_modify: submitted.maintainer_can_modify }),
      ...(forked && headRepo && { head_repo: headRepo }),
    },
  );
  if (made.status !== 201)
    return { error: problemDetail(made.body, "The pull request was not opened."), submitted };
  return redirect(pullPage(params.owner, params.repo, made.body.number));
}

function Picker({ page, base, head }: { page: string; base: string; head: string }) {
  return (
    <Form method="get" action={page} className="compare-picker" key={`${base}\n${head}`}>
      <div className="compare-ref">
        <label htmlFor="compare-base">Base</label>
        <input
          id="compare-base"
          name="base"
          list="compare-branches"
          required
          defaultValue={base}
          aria-describedby="compare-refs-help"
        />
      </div>
      <span className="compare-arrow" aria-hidden="true">
        ←
      </span>
      <div className="compare-ref">
        <label htmlFor="compare-head">Head</label>
        <input
          id="compare-head"
          name="head"
          list="compare-branches"
          required
          defaultValue={head}
          aria-describedby="compare-refs-help"
        />
      </div>
      <button type="submit">Compare</button>
      <p id="compare-refs-help" className="muted compare-help">
        A branch, a tag or a commit SHA of this repository: the head's changes since it left the
        base.
      </p>
    </Form>
  );
}

function aheadText(c: Comparison): string {
  const ahead = countOf(c.ahead_by, "commit", "commits");
  const behind = countOf(c.behind_by, "commit", "commits");
  switch (c.status) {
    case "identical":
      return "The base and the head are the same commit.";
    case "behind":
      return `The head is ${behind} behind the base, with nothing the base lacks.`;
    case "ahead":
      return `The head is ${ahead} ahead of the base.`;
    default:
      return `The head is ${ahead} ahead of and ${behind} behind the base.`;
  }
}

function Commits({
  owner,
  name,
  comparison,
  now,
}: {
  owner: string;
  name: string;
  comparison: Comparison;
  now: number;
}) {
  const { commits, ahead_by } = comparison;
  if (commits.length === 0) return null;
  return (
    <section className="compare-commits" aria-labelledby="compare-commits-title">
      <h3 id="compare-commits-title">{countOf(ahead_by, "commit", "commits")}</h3>
      {ahead_by > commits.length && (
        <p className="muted">
          Showing the newest {commits.length.toLocaleString("en")} of{" "}
          {ahead_by.toLocaleString("en")}, oldest first.
        </p>
      )}
      <RuledList label="Commits in the head">
        {commits.map((c) => {
          const { subject } = messageParts(c.commit.message);
          return (
            <RuledRow key={c.sha} meta={<code className="compare-sha">{shortSha(c.sha)}</code>}>
              <Link
                className="ruled-row-title"
                to={commitPage(owner, name, c.sha)}
                aria-label={subject ? `${subject}, commit ${shortSha(c.sha)}` : undefined}
              >
                {subject || `Commit ${shortSha(c.sha)}`}
              </Link>
              <span className="ruled-row-detail compare-commit-detail">
                <span>{c.commit.author.name}</span>
                <CommitTime iso={c.commit.author.date} now={now} />
                <VerificationBadge verification={c.commit.verification} />
              </span>
            </RuledRow>
          );
        })}
      </RuledList>
    </section>
  );
}

function Files({ files, page }: { files: CompareFiles; page: string }) {
  switch (files.state) {
    case "listed":
      return (
        <ChangedFiles
          files={files.page.files}
          truncated={files.page.truncated}
          pages={files.pages}
        />
      );
    case "stale-cursor":
      return (
        <p className="muted">
          This page of changes is no longer valid. <Link to={page}>Back to the first page</Link>
        </p>
      );
    case "refused":
      return (
        <Message tone="warning" announce={false}>
          {files.detail}
        </Message>
      );
    default:
      return null;
  }
}

function nothingToOpen(compared: Compared): string | null {
  if (compared.state !== "compared") return null;
  const { comparison } = compared;
  if (comparison.ahead_by === 0) return "There is nothing in the head to merge into the base.";
  if (comparison.merge_base_commit === null)
    return "The base and the head share no history: there is nothing to compare them from.";
  return null;
}

export default function Compare({ loaderData }: Route.ComponentProps) {
  const failed = useActionData<typeof action>();
  const navigation = useNavigation();
  const { repo, base, head, compared, branches, now } = loaderData;
  const page = `/${repo.owner}/${repo.name}/compare`;
  const shownAt = head === "" ? page : comparePage(repo.owner, repo.name, base, head);
  const nothing = nothingToOpen(compared);
  const comparison = compared.state === "compared" ? compared.comparison : null;
  const onlyCommit = comparison?.commits.length === 1 ? comparison.commits[0] : undefined;
  const typed = failed?.submitted;
  return (
    <main className="wide">
      <RepoHeader repo={repo} active="pulls" />
      <h2 className="compare-title">Compare changes</h2>
      <datalist id="compare-branches">
        {branches.map((b) => (
          <option key={b} value={b} />
        ))}
      </datalist>
      <Picker page={page} base={base} head={head} />
      {compared.state === "fork" && (
        <Message tone="info" announce={false}>
          <code>{head}</code> names a branch of a fork: this page compares this repository's own
          branches. A pull request from it shows its changes once opened.
        </Message>
      )}
      {compared.state === "refused" && (
        <Message tone="warning" announce={false}>
          {compared.detail}
        </Message>
      )}
      {comparison && (
        <p className="compare-status" data-status={comparison.status}>
          {nothing !== null && <strong>Nothing to compare. </strong>}
          {aheadText(comparison)}
          {comparison.merge_base_commit !== null && comparison.status === "diverged" && (
            <>
              {" "}
              They last shared{" "}
              <Link to={commitPage(repo.owner, repo.name, comparison.merge_base_commit.sha)}>
                <code>{shortSha(comparison.merge_base_commit.sha)}</code>
              </Link>
              .
            </>
          )}
          {nothing !== null && comparison.ahead_by > 0 && ` ${nothing}`}
        </p>
      )}
      {nothing === null || typed !== undefined ? (
        <section className="compare-open panel" aria-labelledby="compare-open-title">
          <h3 id="compare-open-title">Open a pull request</h3>
          <Form method="post" action={shownAt} key={`${base}\n${head}`}>
            <label htmlFor="pr-base">Base branch (merge into)</label>
            <input
              id="pr-base"
              name="base"
              list="compare-branches"
              required
              defaultValue={typed?.base ?? base}
            />
            <label htmlFor="pr-head">Head branch (with the changes)</label>
            <input
              id="pr-head"
              name="head"
              list="compare-branches"
              required
              defaultValue={typed?.head ?? head}
              aria-describedby="pr-head-help"
            />
            <p id="pr-head-help" className="muted">
              A branch of this repository, or <code>owner:branch</code> for a branch of a fork.
            </p>
            <label htmlFor="pr-head-repo">Fork's repository name (optional)</label>
            <input
              id="pr-head-repo"
              name="head_repo"
              defaultValue={typed?.head_repo}
              aria-describedby="pr-head-repo-help"
            />
            <p id="pr-head-repo-help" className="muted">
              Only when the fork's owner has several repositories in this network.
            </p>
            <label htmlFor="pr-title">Title</label>
            <input
              id="pr-title"
              name="title"
              required
              defaultValue={
                typed
                  ? typed.title
                  : onlyCommit
                    ? Array.from(messageParts(onlyCommit.commit.message).subject)
                        .slice(0, MAX_PULL_TITLE_LENGTH)
                        .join("")
                    : ""
              }
            />
            <label htmlFor="pr-body">Description (Markdown, optional)</label>
            <textarea id="pr-body" name="body" className="short" defaultValue={typed?.body} />
            <p>
              <input id="pr-draft" name="draft" type="checkbox" defaultChecked={typed?.draft} />{" "}
              <label htmlFor="pr-draft" className="inline">
                Open as a draft
              </label>
            </p>
            <p>
              <input
                id="pr-maintainer"
                name="maintainer_can_modify"
                type="checkbox"
                defaultChecked={typed?.maintainer_can_modify}
                aria-describedby="pr-maintainer-help"
              />{" "}
              <label htmlFor="pr-maintainer" className="inline">
                Allow edits by maintainers
              </label>
            </p>
            <p id="pr-maintainer-help" className="muted">
              For a head branch in a fork: those with write access here may update it, resolve its
              conflicts and apply suggestions to it.
            </p>
            <p>
              <button
                className="primary"
                type="submit"
                disabled={navigation.state === "submitting"}
              >
                Open pull request
              </button>
            </p>
            {failed?.error && (
              <p className="error" role="alert">
                {failed.error}
              </p>
            )}
          </Form>
        </section>
      ) : null}
      {comparison && (
        <Commits owner={repo.owner} name={repo.name} comparison={comparison} now={now} />
      )}
      {compared.state === "compared" && <Files files={compared.files} page={shownAt} />}
    </main>
  );
}
