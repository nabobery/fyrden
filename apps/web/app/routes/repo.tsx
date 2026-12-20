import type { listBranches, Output } from "@fyrden/api-contract";
import { data, Link } from "react-router";
import { CloneBox } from "../components/clone-box.js";
import { FileFinder } from "../components/file-finder.js";
import { Listing } from "../components/listing.js";
import { Markdown } from "../components/markdown.js";
import { RepoHeader } from "../components/repo-header.js";
import { apiCall, apiGet } from "../lib/api.server.js";
import { dirOf } from "../lib/markdown-place.js";
import { type Contents, decodeText, type Repo } from "../lib/types.js";
import type { Route } from "./+types/repo";
import "./repo.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `${params.owner}/${params.repo} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const base = `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`;
  const repo = await apiGet<Repo>(context, request, base);
  const ref = encodeURIComponent(repo.default_branch);
  const cursor = new URL(request.url).searchParams.get("cursor");
  const page = `ref=${ref}&per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
  const [root, readme] = await Promise.all([
    apiCall<Contents>(context, request, "GET", `${base}/contents?${page}`),
    apiCall<Contents>(context, request, "GET", `${base}/readme?ref=${ref}`),
  ]);
  if (root.status !== 200 && root.status !== 404)
    throw data("The repository's files could not be listed; try again.", { status: root.status });
  const elsewhere = root.status === 404 ? await commitsBesideDefault(context, request, base) : null;
  const readmeText =
    readme.status === 200 && readme.body.type === "file" && readme.body.encoding === "base64"
      ? decodeText(readme.body.content)
      : undefined;
  return {
    repo,
    origin: new URL(request.url).origin,
    // An empty repository has no default branch to list (404); anything else failing is an error.
    entries: root.status === 200 && root.body.type === "dir" ? root.body.entries : null,
    next: root.status === 200 && root.body.type === "dir" ? root.body.next_cursor : null,
    elsewhere,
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
            },
          },
  };
}

type CommitsBesideDefault =
  { on: "no-branch" } | { on: "branch"; branch: string } | { on: "unknown" };

async function commitsBesideDefault(
  context: Route.LoaderArgs["context"],
  request: Request,
  base: string,
): Promise<CommitsBesideDefault> {
  const listed = await apiCall<Output<typeof listBranches>>(
    context,
    request,
    "GET",
    `${base}/branches?per_page=1`,
  ).catch(() => null);
  if (listed?.status !== 200) return { on: "unknown" };
  const branch = listed.body.branches[0]?.name;
  return branch === undefined ? { on: "no-branch" } : { on: "branch", branch };
}

export default function RepoHome({ loaderData }: Route.ComponentProps) {
  const { repo, origin, entries, next, readme, elsewhere } = loaderData;
  const base = `/${repo.owner}/${repo.name}`;
  const ref = encodeURIComponent(repo.default_branch);
  const writer = repo.permissions?.push === true;
  return (
    <main>
      <RepoHeader repo={repo} active="code" />
      <div className="repo-home">
        <div className="repo-home-main">
          <div className="repo-toolbar">
            <span className="repo-branch">
              Branch <code>{repo.default_branch}</code>
            </span>
            <div className="repo-toolbar-actions">
              {entries !== null && (
                <FileFinder owner={repo.owner} repo={repo.name} gitRef={repo.default_branch} />
              )}
              <Link className="button" to={`${base}/edit/${ref}/?new=1`}>
                Add a file
              </Link>
            </div>
          </div>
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
          {readme && (
            <section className="repo-readme" aria-labelledby="readme">
              <h2 id="readme">{readme.name}</h2>
              <Markdown source={readme.source} at={readme.at} />
            </section>
          )}
        </div>
        <aside className="repo-about" aria-label="About this repository">
          {repo.description && (
            <div className="repo-about-block">
              <p className="repo-description">{repo.description}</p>
            </div>
          )}
          <div className="repo-about-block">
            <CloneBox cloneUrl={`${origin}${base}.git`} />
          </div>
          <div className="repo-about-block">
            <h2 className="repo-about-label">Download</h2>
            <p className="repo-downloads">
              <a className="button" href={`${base}/archive/tar.gz?ref=${ref}`}>
                Download .tar.gz
              </a>
              <a className="button" href={`${base}/archive/zip?ref=${ref}`}>
                Download .zip
              </a>
            </p>
          </div>
        </aside>
      </div>
    </main>
  );
}
