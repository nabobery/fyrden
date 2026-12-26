import { data, Link, redirect } from "react-router";
import { CodePath } from "../components/code-path.js";
import { FileFinder } from "../components/file-finder.js";
import { Listing } from "../components/listing.js";
import { branchOf, RefSwitcher } from "../components/ref-switcher.js";
import { RepoHeader } from "../components/repo-header.js";
import { useViewer } from "../components/run-ui.js";
import { apiCall, bodyOf, type Problem } from "../lib/api.server.js";
import { readRefChoices } from "../lib/refs.server.js";
import { readRepoHeading } from "../lib/repo-heading.server.js";
import { refAndPath } from "../lib/target.js";
import { type Contents, encodePath } from "../lib/types.js";
import type { Route } from "./+types/repo.tree";
import "./code.css";

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `${loaderData?.path || "/"} · ${params.owner}/${params.repo} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const { ref, path } = refAndPath(request);
  const base = `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`;
  const cursor = new URL(request.url).searchParams.get("cursor");
  const at = `ref=${encodeURIComponent(ref)}&per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
  const answer = await apiCall<Contents | Problem>(
    context,
    request,
    "GET",
    path ? `${base}/contents/${encodePath(path)}?${at}` : `${base}/contents?${at}`,
  );
  const missing =
    answer.status === 404 && (answer.body as Problem | null)?.code === "path_not_found";
  const contents = missing ? null : (bodyOf(answer, request) as Contents);
  if (contents !== null && contents.type !== "dir")
    throw redirect(
      `/${params.owner}/${params.repo}/blob/${encodeURIComponent(ref)}/${encodePath(path)}`,
    );
  const [heading, refs] = await Promise.all([
    readRepoHeading(context, request, params.owner, params.repo),
    readRefChoices(context, request, params.owner, params.repo),
  ]);
  const shown = {
    heading,
    refs,
    owner: heading.owner,
    repo: heading.name,
    ref,
    path,
    entries: contents?.type === "dir" ? contents.entries : null,
    next: contents?.type === "dir" ? contents.next_cursor : null,
  };
  return missing ? data(shown, { status: 404 }) : shown;
}

export default function Tree({ loaderData }: Route.ComponentProps) {
  const { heading, refs, owner, repo, ref, path, entries, next } = loaderData;
  const treeAt = (name: string) =>
    `/${owner}/${repo}/tree/${encodeURIComponent(name)}${path ? `/${encodePath(path)}` : ""}`;
  const here = treeAt(ref);
  const branch = branchOf(ref, refs, heading.defaultBranch);
  const viewer = useViewer();
  return (
    <main>
      <RepoHeader repo={heading} active="code" />
      <div className="code-toolbar">
        <div className="code-toolbar-place">
          <RefSwitcher
            owner={owner}
            repo={repo}
            current={ref}
            choices={refs}
            defaultBranch={heading.defaultBranch}
            hrefOf={treeAt}
          />
          <CodePath repo={heading} gitRef={ref} path={path} />
        </div>
        <div className="code-toolbar-actions">
          <FileFinder owner={owner} repo={repo} gitRef={ref} />
          {branch !== null && viewer !== null && (
            <Link
              className="button"
              to={`/${owner}/${repo}/edit/${encodeURIComponent(branch)}/${encodePath(path)}?new=1`}
            >
              Add a file here
            </Link>
          )}
        </div>
      </div>
      {entries === null ? (
        <>
          <h2>Not found</h2>
          <p>
            This folder doesn't exist at <code>{ref}</code>.{" "}
            <Link to={`/${owner}/${repo}/tree/${encodeURIComponent(ref)}`}>
              See the top of <code>{ref}</code>
            </Link>
          </p>
        </>
      ) : (
        <Listing owner={owner} repo={repo} gitRef={ref} entries={entries} />
      )}
      {next && (
        <nav className="pager" aria-label="File pages">
          <Link className="button" to={`${here}?cursor=${encodeURIComponent(next)}`}>
            More files
          </Link>
        </nav>
      )}
    </main>
  );
}
