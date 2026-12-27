import type { listStarred, Output } from "@fyrden/api-contract";
import { data, Link, redirect, useActionData } from "react-router";
import { CodeMenu } from "../components/code-menu.js";
import { FileFinder } from "../components/file-finder.js";
import { PlusIcon, StarIcon } from "../components/icons.js";
import { Listing } from "../components/listing.js";
import { Markdown } from "../components/markdown.js";
import { Message } from "../components/message.js";
import { type RefChoices, RefSwitcher } from "../components/ref-switcher.js";
import { RepoActions, RepoHeader, type RepoIntent } from "../components/repo-header.js";
import {
  type ApiResult,
  apiCall,
  apiGet,
  assertSameOrigin,
  hasSessionCookie,
  type Problem,
  readForm,
  signedInUser,
  signInRedirect,
  signInUrl,
  withSecondary,
} from "../lib/api.server.js";
import { countOf } from "../lib/counts.js";
import { logServerError } from "../lib/log-error.server.js";
import { dirOf } from "../lib/markdown-place.js";
import { repoApiPath } from "../lib/pulls.js";
import { readRefChoices } from "../lib/refs.server.js";
import { type Contents, decodeText, type Repo } from "../lib/types.js";
import { OTHER_VIEWER, sameViewer } from "../lib/viewer.server.js";
import type { Route } from "./+types/repo";
import "./repo.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `${params.owner}/${params.repo} · Fyrden` }];
}

const STARS_READ = 30;

/**
 * Whether the viewer starred `repoId`, from the first page of their stars (no operation answers
 * it for one repository): null when that page neither holds it nor is their last.
 */
function starredOf(page: ApiResult<Output<typeof listStarred>>, repoId: string): boolean | null {
  if (page.status !== 200) return null;
  if (page.body.repos.some((starred) => starred.id === repoId)) return true;
  return page.body.next_cursor === null ? false : null;
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const base = repoApiPath(params.owner, params.repo);
  const cursor = new URL(request.url).searchParams.get("cursor");
  const page = `per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
  const [repo, [viewer, root, readme, refs, starredPage]] = await withSecondary(
    apiGet<Repo>(context, request, base),
    Promise.all([
      signedInUser(context, request).catch((error: unknown) => {
        logServerError(error, request);
        return null;
      }),
      apiCall<Contents>(context, request, "GET", `${base}/contents?${page}`),
      apiCall<Contents>(context, request, "GET", `${base}/readme`),
      readRefChoices(context, request, params.owner, params.repo),
      hasSessionCookie(request)
        ? apiCall<Output<typeof listStarred>>(
            context,
            request,
            "GET",
            `/user/starred?per_page=${STARS_READ}`,
          ).catch(() => null)
        : null,
    ]),
  );
  const empty =
    root.status === 404 ||
    (root.status === 409 && (root.body as unknown as Problem | null)?.code === "repo_empty");
  if (root.status !== 200 && !empty)
    throw data("The repository's files could not be listed; try again.", { status: root.status });
  const ref = encodeURIComponent(repo.default_branch);
  const starred = viewer && starredPage ? starredOf(starredPage, repo.id) : null;
  const readmeText =
    readme.status === 200 && readme.body.type === "file" && readme.body.encoding === "base64"
      ? decodeText(readme.body.content)
      : undefined;
  return {
    repo,
    viewer,
    starred,
    signIn: signInUrl(request),
    origin: new URL(request.url).origin,
    refs,
    // An empty repository answers 409 `repo_empty` (or 404 for a missing ref); anything else is an error.
    entries: root.status === 200 && root.body.type === "dir" ? root.body.entries : null,
    next: root.status === 200 && root.body.type === "dir" ? root.body.next_cursor : null,
    elsewhere: empty ? commitsBesideDefault(refs) : null,
    readme:
      readmeText === undefined
        ? null
        : {
            name: readme.body.type === "file" ? readme.body.name : "README",
            source: readmeText,
            // Rendered in the browser (see components/markdown.tsx), its links into the repository.
            at: {
              base: `/${params.owner}/${params.repo}`,
              ref,
              dir: readme.body.type === "file" ? dirOf(readme.body.path) : "",
              rawImages: viewer !== null,
            },
          },
  };
}

type CommitsBesideDefault =
  { on: "no-branch" } | { on: "branch"; branch: string } | { on: "unknown" };

function commitsBesideDefault(refs: RefChoices | null): CommitsBesideDefault {
  if (refs === null) return { on: "unknown" };
  const branch = refs.branches[0];
  return branch === undefined ? { on: "no-branch" } : { on: "branch", branch };
}

type Acted =
  { intent: "star" | "unstar"; starred: boolean } | { intent: RepoIntent | null; error: string };

const INTENTS: readonly string[] = ["star", "unstar", "fork", "generate"] satisfies RepoIntent[];

export async function action({ request, context, params }: Route.ActionArgs): Promise<Acted> {
  assertSameOrigin(request);
  const form = await readForm(request);
  const asked = String(form.get("intent") ?? "");
  if (!INTENTS.includes(asked))
    return { intent: null, error: "That is not something this page does." };
  const intent = asked as RepoIntent;
  if (!(await sameViewer(context, request, form))) return { intent, error: OTHER_VIEWER };
  const named = `${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`;
  const name = String(form.get("name") ?? "").trim();
  const answer =
    intent === "star"
      ? await apiCall<Problem>(context, request, "PUT", `/user/starred/${named}`)
      : intent === "unstar"
        ? await apiCall<Problem>(context, request, "DELETE", `/user/starred/${named}`)
        : await apiCall<Problem | Repo>(
            context,
            request,
            "POST",
            `/repos/${named}/${intent === "fork" ? "forks" : "generate"}`,
            name === "" ? {} : { name },
          );
  if (answer.status === 401) throw signInRedirect(request);
  if (answer.status >= 200 && answer.status < 300) {
    if (intent === "star" || intent === "unstar") return { intent, starred: intent === "star" };
    const made = answer.body as Repo;
    throw redirect(`/${encodeURIComponent(made.owner)}/${encodeURIComponent(made.name)}`);
  }
  const said = (answer.body as Problem | null)?.detail;
  return { intent, error: said ?? FAILED[intent] };
}

const FAILED: Record<RepoIntent, string> = {
  star: "The repository was not starred; try again.",
  unstar: "The star was not taken off; try again.",
  fork: "The repository was not forked; try again.",
  generate: "No repository was created; try again.",
};

export default function RepoHome({ loaderData }: Route.ComponentProps) {
  const { repo, viewer, signIn, origin, refs, entries, next, readme, elsewhere } = loaderData;
  const acted = useActionData<typeof action>();
  const starred = acted && "starred" in acted ? acted.starred : loaderData.starred;
  const base = `/${repo.owner}/${repo.name}`;
  const ref = encodeURIComponent(repo.default_branch);
  const writer = repo.permissions?.push === true;
  return (
    <main>
      <RepoHeader
        repo={repo}
        active="code"
        actions={
          <RepoActions
            repo={repo}
            viewer={viewer}
            starred={starred}
            signIn={signIn}
            origin={origin}
          />
        }
      />
      {acted && "error" in acted && <Message tone="error">{acted.error}</Message>}
      <div className="repo-home">
        <div className="repo-home-main">
          <div className="repo-toolbar">
            <RefSwitcher
              owner={repo.owner}
              repo={repo.name}
              current={repo.default_branch}
              choices={refs}
              defaultBranch={repo.default_branch}
              hrefOf={(name) => `${base}/tree/${encodeURIComponent(name)}`}
            />
            <div className="repo-toolbar-actions">
              {entries !== null && (
                <FileFinder owner={repo.owner} repo={repo.name} gitRef={repo.default_branch} />
              )}
              <CodeMenu
                origin={origin}
                owner={repo.owner}
                repo={repo.name}
                gitRef={repo.default_branch}
              />
            </div>
          </div>
          <div className="repo-files">
            {entries === null ? (
              <section className="repo-empty" aria-labelledby="repo-empty">
                {elsewhere?.on === "no-branch" ? (
                  <>
                    <h2 id="repo-empty">This repository has no branches</h2>
                    <p>
                      {writer
                        ? "Push an existing repository to it with these commands. If it has no tags either, you can start it here with Add a file."
                        : "Someone who can write to it can push an existing repository to it with these commands."}
                    </p>
                  </>
                ) : (
                  <>
                    <h2 id="repo-empty">
                      The default branch <code>{repo.default_branch}</code> has no commits
                    </h2>
                    {elsewhere?.on !== "branch" ? (
                      <p>
                        Either the repository is empty or its commits are on other branches or tags.
                        These commands push to the default branch.
                      </p>
                    ) : (
                      <p>
                        Other branches have commits, such as{" "}
                        <Link to={`${base}/tree/${encodeURIComponent(elsewhere.branch)}`}>
                          <code>{elsewhere.branch}</code>
                        </Link>
                        . These commands push to the default branch.
                      </p>
                    )}
                  </>
                )}
                <pre className="repo-empty-commands">{`git remote add origin ${origin}${base}.git\ngit push -u origin ${repo.default_branch}`}</pre>
              </section>
            ) : (
              <>
                <Listing
                  owner={repo.owner}
                  repo={repo.name}
                  gitRef={repo.default_branch}
                  entries={entries}
                />
                {next && (
                  <p>
                    <Link to={`?cursor=${encodeURIComponent(next)}`}>More files</Link>
                  </p>
                )}
              </>
            )}
            {viewer !== null && (
              <p className="repo-add-file">
                <Link to={`${base}/edit/${ref}/?new=1`}>
                  <PlusIcon />
                  Add a file
                </Link>
              </p>
            )}
          </div>
          {readme && (
            <section className="repo-readme" aria-labelledby="readme">
              <h2 id="readme">{readme.name}</h2>
              <div className="repo-readme-body">
                <Markdown source={readme.source} at={readme.at} />
              </div>
            </section>
          )}
        </div>
        <aside className="repo-about" aria-labelledby="repo-about">
          <h2 id="repo-about" className="repo-about-label">
            About
          </h2>
          <p className={repo.description ? "repo-description" : "repo-description muted"}>
            {repo.description || "No description."}
          </p>
          {(repo.fork || repo.is_template) && (
            <p className="repo-badges">
              {repo.fork && <span className="badge">Fork</span>}
              {repo.is_template && <span className="badge">Template</span>}
            </p>
          )}
          <p className="repo-about-fact">
            <StarIcon />
            {countOf(repo.stargazers_count, "star", "stars")}
          </p>
        </aside>
      </div>
    </main>
  );
}
