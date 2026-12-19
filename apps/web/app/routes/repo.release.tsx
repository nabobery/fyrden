import { Form, Link, redirect, useActionData, useNavigation } from "react-router";
import { Markdown } from "../components/markdown.js";
import { Message } from "../components/message.js";
import { AssetsTable } from "../components/release-assets.js";
import { RepoHeader } from "../components/repo-header.js";
import { StatusBadge } from "../components/status-badge.js";
import { apiCall, apiGet, assertSameOrigin, checkSession, readForm } from "../lib/api.server.js";
import type { EditResult, Scope } from "../lib/edits.js";
import { editSender } from "../lib/edits.server.js";
import { positiveId } from "../lib/pages.js";
import { field, repoApiPath, when } from "../lib/pulls.js";
import {
  isLatestRelease,
  latestRelease,
  type Release,
  releaseBadge,
  releaseByTagApi,
  releaseEditor,
  sourceArchive,
  tagNotice,
} from "../lib/releases.js";
import { tagOfPage } from "../lib/target.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.release";
import "./repo.records.css";

type ReleaseScope = Scope & { owner: string; repo: string; page: "release" };

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `${params["*"]} · Releases · ${params.owner}/${params.repo} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const base = repoApiPath(params.owner, params.repo);
  const [repo, release, session, latest] = await Promise.all([
    apiGet<Repo>(context, request, base),
    apiGet<Release>(context, request, releaseByTagApi(base, tagOfPage(request))),
    checkSession(context, request),
    apiCall(context, request, "GET", `${base}/releases/latest`).then(latestRelease, () => null),
  ]);
  return {
    repo,
    release,
    latest,
    viewer: session.state === "signed-in" ? session.user.id : null,
  };
}

export async function action({
  request,
  context,
  params,
}: Route.ActionArgs): Promise<EditResult<ReleaseScope>> {
  assertSameOrigin(request);
  const form = await readForm(request, 16 * 1024);
  const sender = await editSender(
    context,
    request,
    form,
    (viewer): ReleaseScope => ({
      viewer,
      owner: params.owner,
      repo: params.repo,
      page: "release",
    }),
    () => undefined,
  );
  if (sender.refused) return sender.refused;
  const id = positiveId(field(form, "id"));
  if (id === null) return sender.refuse("No such release.");
  const result = await sender.send(
    "DELETE",
    `${repoApiPath(params.owner, params.repo)}/releases/${id}`,
    undefined,
    "delete",
    "The release was not deleted.",
  );
  if (result.ok) throw redirect(`/${params.owner}/${params.repo}/releases`);
  return result;
}

export default function ReleasePage({ loaderData }: Route.ComponentProps) {
  const { repo, release, latest, viewer } = loaderData;
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const manage = viewer !== null && repo.permissions?.push === true;
  const notice = tagNotice(release);
  const badge = releaseBadge(release);
  return (
    <main>
      <RepoHeader repo={repo} active="releases" />
      <div className="release-head">
        <p className="record-crumbs">
          <Link to={`/${repo.owner}/${repo.name}/releases`}>Releases</Link> /
        </p>
        <h2 className="release-title">{release.name || release.tag_name}</h2>
        <p className="release-facts">
          <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
          {isLatestRelease(release, latest) && <StatusBadge tone="latest">Latest</StatusBadge>}
          <code className="record-tag">{release.tag_name}</code>
          <span>
            {release.published_at === null
              ? `created ${when(release.created_at)}`
              : `published ${when(release.published_at)}`}
          </span>
        </p>
        {manage && (
          <p className="records-toolbar">
            <Link className="button" to={releaseEditor(repo.owner, repo.name, release.tag_name)}>
              Edit release
            </Link>
          </p>
        )}
      </div>
      {notice && (
        <div role="note">
          <Message tone="warning" announce={false}>
            {notice}
          </Message>
        </div>
      )}
      {result?.error && <Message tone="error">{result.error}</Message>}
      <section className="release-notes" aria-label="Release notes">
        {release.body ? <Markdown source={release.body} /> : <p className="muted">No notes.</p>}
      </section>
      <section className="release-section" aria-labelledby="assets-heading">
        <h3 id="assets-heading">Assets</h3>
        <AssetsTable owner={repo.owner} repo={repo.name} release={release} />
      </section>
      {release.commit_sha && (
        <section className="release-section" aria-label="Source code">
          <h3>Source code</h3>
          <p className="records-toolbar">
            <a
              className="button"
              href={sourceArchive(repo.owner, repo.name, "tar.gz", release.commit_sha)}
            >
              Source (tar.gz)
            </a>
            <a
              className="button"
              href={sourceArchive(repo.owner, repo.name, "zip", release.commit_sha)}
            >
              Source (zip)
            </a>
          </p>
        </section>
      )}
      {manage && (
        <details className="release-delete">
          <summary>Delete</summary>
          <Form method="post">
            <input type="hidden" name="id" value={release.id} />
            <input type="hidden" name="viewer" value={viewer} />
            <p className="muted">The tag stays. Only the release goes.</p>
            <button type="submit" className="danger" disabled={busy}>
              {`Delete release ${release.tag_name}`}
            </button>
          </Form>
        </details>
      )}
    </main>
  );
}
