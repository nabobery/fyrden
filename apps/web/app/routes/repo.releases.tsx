import { Form, Link, useActionData, useNavigation } from "react-router";
import { ActionPanel } from "../components/action-panel.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { RepoHeader } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { StatusBadge } from "../components/status-badge.js";
import {
  apiCall,
  apiCallBounded,
  apiFetch,
  apiGet,
  assertSameOrigin,
  bodyOf,
  checkSession,
  readForm,
} from "../lib/api.server.js";
import { viewerRefusal } from "../lib/edits.server.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import { repoApiPath, when } from "../lib/pulls.js";
import {
  formatBytes,
  isLatestRelease,
  latestRelease,
  type ReleasesPage,
  type Retained,
  releaseBadge,
  releasePage,
  tagNotice,
} from "../lib/releases.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.releases";
import "./repo.records.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Releases · ${params.owner}/${params.repo} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const base = repoApiPath(params.owner, params.repo);
  const [repo, page, latest] = await Promise.all([
    apiGet<Repo>(context, request, base),
    apiCallBounded<ReleasesPage>(
      context,
      request,
      `${base}/releases?${pageQuery(url, "cursor", 30)}`,
    ),
    apiCall(context, request, "GET", `${base}/releases/latest`).then(latestRelease, () => null),
  ]);
  const listed = bodyOf(page, request);
  // Only an admin may purge, so only an admin is shown what is kept; a missing field means no.
  const admin = repo.permissions?.admin === true;
  const [retained, session] = admin
    ? await Promise.all([
        apiCall<Retained>(context, request, "GET", `${base}/releases/retained`)
          .then((answer) => (answer.status === 200 ? answer.body : null))
          .catch(() => null),
        checkSession(context, request),
      ])
    : [null, null];
  return {
    repo,
    retained,
    // Whose page it is: the purge it offers is sent only by that viewer.
    viewer: session?.state === "signed-in" ? session.user.id : null,
    releases: listed.releases,
    latest,
    pages: pageLinks(url, "cursor", listed.next_cursor),
  };
}

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  if (form.get("intent") !== "purge") return { error: "Nothing to do." };
  // Can't be undone: never for a viewer other than the one the page was drawn for.
  const refusal = await viewerRefusal(context, request, form);
  if (refusal) return { error: refusal };
  const res = await apiFetch(
    context,
    request,
    "POST",
    `${repoApiPath(params.owner, params.repo)}/releases/retained/purge`,
    "{}",
  );
  const body = (await res.json().catch(() => null)) as {
    objects?: number;
    bytes?: number;
    detail?: string;
  } | null;
  if (res.ok) return { purging: { objects: body?.objects ?? 0, bytes: body?.bytes ?? 0 } };
  return { error: body?.detail ?? `The retained files were not purged (${res.status}).` };
}

export default function Releases({ loaderData }: Route.ComponentProps) {
  const { repo, retained, viewer, releases, latest, pages } = loaderData;
  const answer = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const base = `/${repo.owner}/${repo.name}`;
  return (
    <main>
      <RepoHeader repo={repo} active="releases" />
      {repo.permissions?.push === true && (
        <p className="records-toolbar">
          <Link className="button" to={`${base}/releases/new`}>
            New release
          </Link>
        </p>
      )}
      {releases.length === 0 ? (
        <Message tone="info" announce={false}>
          {pages.first ? "No more releases." : "No releases yet."}
        </Message>
      ) : (
        <div className="records">
          <RuledList label="Releases">
            {releases.map((release) => {
              const notice = tagNotice(release);
              const badge = releaseBadge(release);
              const at = release.published_at ?? release.created_at;
              return (
                <RuledRow
                  key={release.id}
                  icon={<StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>}
                  meta={
                    <>
                      {release.published_at === null ? "created" : "published"} {when(at)}
                    </>
                  }
                >
                  <h2 className="record-title">
                    <Link to={releasePage(repo.owner, repo.name, release.tag_name)}>
                      {release.name || release.tag_name}
                    </Link>
                    {isLatestRelease(release, latest) && (
                      <>
                        {" "}
                        <StatusBadge tone="latest">Latest</StatusBadge>
                      </>
                    )}
                  </h2>
                  <span className="ruled-row-detail">
                    <code className="record-tag">{release.tag_name}</code>
                  </span>
                  {notice && <span className="ruled-row-detail">{notice}</span>}
                </RuledRow>
              );
            })}
          </RuledList>
        </div>
      )}
      <Pager links={pages} label="Release" />
      {retained && (
        <ActionPanel titleId="retained-heading" title="Replaced and deleted assets">
          <p>
            {retained.objects === 0
              ? "No files of replaced or deleted assets are kept."
              : `${retained.objects} ${retained.objects === 1 ? "file" : "files"} of replaced or deleted assets, ${formatBytes(retained.bytes)}, ${retained.objects === 1 ? "is" : "are"} kept on the account's storage quota for 30 days after the change, so a restore can bring ${retained.objects === 1 ? "it" : "them"} back.`}
          </p>
          {answer && "purging" in answer && (
            <Message tone="success">
              {`Purging ${answer.purging.objects} ${answer.purging.objects === 1 ? "file" : "files"} (${formatBytes(answer.purging.bytes)}). The quota falls as they go.`}
            </Message>
          )}
          {answer && "error" in answer && <Message tone="error">{answer.error}</Message>}
          {retained.objects > 0 && viewer !== null && (
            <details>
              <summary>Purge now</summary>
              <Form method="post">
                <input type="hidden" name="viewer" value={viewer} />
                <p>
                  Purging removes these files now. A restore can't bring them back: a release
                  restored to a state naming one finds its file missing.
                </p>
                <button
                  type="submit"
                  name="intent"
                  value="purge"
                  className="danger"
                  disabled={busy}
                >
                  Purge retained files
                </button>
              </Form>
            </details>
          )}
        </ActionPanel>
      )}
    </main>
  );
}
