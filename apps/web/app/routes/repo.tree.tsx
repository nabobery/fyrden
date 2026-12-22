import { Link } from "react-router";
import { CodePath } from "../components/code-path.js";
import { FileFinder } from "../components/file-finder.js";
import { Listing } from "../components/listing.js";
import { RefSwitcher } from "../components/ref-switcher.js";
import { RepoHeader } from "../components/repo-header.js";
import { apiGet } from "../lib/api.server.js";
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
  const contents = await apiGet<Contents>(
    context,
    request,
    path ? `${base}/contents/${encodePath(path)}?${at}` : `${base}/contents?${at}`,
  );
  if (contents.type !== "dir") throw new Response("Not a directory", { status: 404 });
  const [heading, refs] = await Promise.all([
    readRepoHeading(context, request, params.owner, params.repo),
    readRefChoices(context, request, params.owner, params.repo),
  ]);
  return {
    heading,
    refs,
    owner: heading.owner,
    repo: heading.name,
    ref,
    path,
    entries: contents.entries,
    next: contents.next_cursor,
  };
}

export default function Tree({ loaderData }: Route.ComponentProps) {
  const { heading, refs, owner, repo, ref, path, entries, next } = loaderData;
  const treeAt = (name: string) =>
    `/${owner}/${repo}/tree/${encodeURIComponent(name)}${path ? `/${encodePath(path)}` : ""}`;
  const here = treeAt(ref);
  return (
    <main>
      <RepoHeader repo={heading} active="code" />
      <div className="code-toolbar">
        <div className="code-toolbar-place">
          <RefSwitcher current={ref} choices={refs} hrefOf={treeAt} />
          <CodePath repo={heading} gitRef={ref} path={path} />
        </div>
        <div className="code-toolbar-actions">
          <FileFinder owner={owner} repo={repo} gitRef={ref} />
          <Link
            className="button"
            to={`/${owner}/${repo}/edit/${encodeURIComponent(ref)}/${encodePath(path)}?new=1`}
          >
            Add a file here
          </Link>
        </div>
      </div>
      <Listing owner={owner} repo={repo} gitRef={ref} entries={entries} />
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
