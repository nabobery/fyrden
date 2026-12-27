import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Link,
  type ShouldRevalidateFunctionArgs,
  useActionData,
  useSearchParams,
} from "react-router";
import {
  DiffStat,
  type FileEntry,
  FileStatus,
  PathName,
  shownPath,
} from "../components/changed-file.js";
import { FileChanges, type Patches, patchOf } from "../components/diff/file-changes.js";
import {
  isShown,
  type PatchStart,
  plainLines,
  shownLines,
  startOfPatch,
} from "../components/diff/patch.js";
import {
  AppliedSuggestion,
  LineCommentForm,
  type LinePick,
  type RefusedLineComment,
  SentReply,
  ThreadView,
  UnplacedLineDrafts,
} from "../components/diff/thread.js";
import { useViewed, type Viewed, ViewedCheckbox, viewedScope } from "../components/diff/viewed.js";
import { WindowVirtualizer } from "../components/diff/window-virtualizer.js";
import { Drafts } from "../components/drafts.js";
import { FileTree } from "../components/file-tree.js";
import { FilterTabs } from "../components/filter-tabs.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { PullHeader } from "../components/pull-header.js";
import { ReviewForm } from "../components/review-form.js";
import { apiCall, assertSameOrigin, bodyOf, checkSession, readForm } from "../lib/api.server.js";
import { utf8Length } from "../lib/continuation.js";
import { countOf } from "../lib/counts.js";
import { viewerRefusal } from "../lib/edits.server.js";
import { type PageLinks, pageLinks } from "../lib/pages.js";
import {
  field,
  type PatchOmitted,
  type PullFilesPage,
  type PullRequest,
  pullPage,
  type ReviewCommentsPage,
  rawField,
  sameComparison,
  type Thread,
} from "../lib/pulls.js";
import { type ActionResult, pullApiOf, send, submitReview } from "../lib/pulls.server.js";
import { commentsPageQuery, filesByPath, threadsFromPage } from "../lib/review-threads.server.js";
import type { Route } from "./+types/repo.pull.files";
import { FILES_PER_PAGE, type PagePatches } from "./repo.pull.patches.js";
import "./pull-tab.css";
import "./repo.pull.files.css";

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  const title = loaderData?.pull.title ?? `#${params.number}`;
  return [{ title: `Files · ${title} · ${params.owner}/${params.repo} · Fyrden` }];
}

/** Bytes of a files-page form at most: a comment of 65,536 characters, URL-encoded, and the rest. */
const FILES_FORM_MAX_BYTES = 9 * 65_536 + 16 * 1024;

/**
 * The start of the page's first hunks, for the server to draw: every other patch, and all of this
 * one, is loaded once the page is in the browser. Null when not one changed line fits.
 */
function firstPatchOf(files: PullFilesPage["files"]): FirstPatch | null {
  const first = files.find((f) => f.patch);
  if (!first?.patch) return null;
  const start = startOfPatch(first.patch);
  if (plainLines(start.patch).every((line) => line.kind === "hunk")) return null;
  return { filename: first.filename, ...start };
}

type FirstPatch = PatchStart & { filename: string };

export const INLINE_PATCHES_MAX_BYTES = 128 * 1024;

export function shouldRevalidate({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs): boolean {
  if (
    (formMethod && formMethod.toUpperCase() !== "GET") ||
    currentUrl.pathname !== nextUrl.pathname ||
    currentUrl.search === nextUrl.search
  )
    return defaultShouldRevalidate;
  const before = new URLSearchParams(currentUrl.search);
  const after = new URLSearchParams(nextUrl.search);
  before.delete("style");
  after.delete("style");
  before.sort();
  after.sort();
  if (before.toString() === after.toString()) return false;
  return defaultShouldRevalidate;
}

export function styleHref(
  page: string,
  searchParams: URLSearchParams,
  style: "unified" | "split",
): string {
  const query = new URLSearchParams(searchParams);
  if (style === "split") query.set("style", "split");
  else query.delete("style");
  const search = query.toString();
  return search ? `${page}/files?${search}` : `${page}/files`;
}

function withStyleHref(href: string | null, style: "unified" | "split"): string | null {
  if (href === null) return null;
  const at = href.indexOf("?");
  const pathname = at === -1 ? href : href.slice(0, at);
  const query = new URLSearchParams(at === -1 ? "" : href.slice(at + 1));
  if (style === "split") query.set("style", "split");
  else query.delete("style");
  const search = query.toString();
  return search ? `${pathname}?${search}` : pathname;
}

export function withStyle(links: PageLinks, style: "unified" | "split"): PageLinks {
  return {
    first: withStyleHref(links.first, style),
    next: withStyleHref(links.next, style),
  };
}

function inlinePatchesOf(files: PullFilesPage["files"]): PagePatches["patches"] | null {
  let bytes = 0;
  for (const f of files) {
    if (f.patch === undefined) continue;
    bytes += utf8Length(f.patch);
    if (bytes > INLINE_PATCHES_MAX_BYTES) return null;
  }
  return files.map((f) => ({ filename: f.filename, patch: f.patch ?? null }));
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const api = pullApiOf(params);
  const cursor = url.searchParams.get("cursor");
  const commentsAt = url.searchParams.get("comments");
  const query = new URLSearchParams({ per_page: String(FILES_PER_PAGE) });
  if (cursor) query.set("cursor", cursor);
  const [pullRes, session, filesRes, commentsRes] = await Promise.all([
    apiCall<PullRequest>(context, request, "GET", api),
    checkSession(context, request),
    apiCall<PullFilesPage>(context, request, "GET", `${api}/files?${query.toString()}`),
    apiCall<ReviewCommentsPage>(
      context,
      request,
      "GET",
      `${api}/comments?${commentsPageQuery(commentsAt)}`,
    ),
  ]);
  const pull = bodyOf(pullRes, request);
  const page = bodyOf(filesRes, request);
  const commentsPage = bodyOf(commentsRes, request);
  const { threads, next } = threadsFromPage(
    commentsPage,
    commentsAt,
    pull,
    filesByPath(page.files),
  );
  return {
    owner: params.owner,
    repo: params.repo,
    pull,
    viewer: session.state === "signed-in" ? session.user.id : null,
    viewerHandle: session.state === "signed-in" ? session.user.handle : null,
    viewerKnown: session.state !== "unknown",
    cursor,
    files: page.files.map(
      ({ patch, ...rest }): FileEntry => ({ ...rest, hasPatch: patch !== undefined }),
    ),
    firstPatch: firstPatchOf(page.files),
    inlinePatches: inlinePatchesOf(page.files),
    headSha: page.head_sha,
    mergeBaseSha: page.merge_base_sha,
    truncated: page.truncated,
    pages: pageLinks(url, "cursor", page.next_cursor),
    threads,
    threadPages: pageLinks(url, "comments", next),
    diffStyle:
      url.searchParams.get("style") === "split" ? ("split" as const) : ("unified" as const),
  };
}

function lineOf(form: FormData, name: string): number | undefined {
  const value = field(form, name);
  return /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : undefined;
}

export async function action({
  request,
  context,
  params,
}: Route.ActionArgs): Promise<ActionResult & { lineComment?: RefusedLineComment }> {
  assertSameOrigin(request);
  const form = await readForm(request, FILES_FORM_MAX_BYTES);
  // The form was made for one viewer: another signed in since (another tab) sends nothing.
  const refused = await viewerRefusal(context, request, form);
  if (refused) return { error: refused };
  const api = pullApiOf(params);
  const post = (path: string, body: unknown, intent: string, fallback: string) =>
    send(context, request, "POST", `${api}${path}`, body, intent, fallback);
  switch (field(form, "intent")) {
    case "comment": {
      const body = rawField(form, "body");
      const line = lineOf(form, "line");
      const start = lineOf(form, "start_line");
      const side: "LEFT" | "RIGHT" = field(form, "side") === "LEFT" ? "LEFT" : "RIGHT";
      const refuse = (error: string) => ({
        error,
        lineComment: {
          error,
          path: rawField(form, "path"),
          side,
          start: field(form, "start_line"),
          line: field(form, "line"),
          body,
          head: field(form, "commit_id"),
          base: field(form, "merge_base_sha"),
          viewer: field(form, "viewer"),
        },
      });
      if (!body.trim()) return refuse("Write a comment first.");
      if (line === undefined) return refuse("Name the line to comment on.");
      if (field(form, "start_line") && (start === undefined || start > line))
        return refuse("The first line must be a line number no later than the last.");
      const sent = await post(
        "/comments",
        {
          body,
          commit_id: field(form, "commit_id"),
          // The old side of a renamed file is its old path, at the merge base.
          path: (side === "LEFT" && rawField(form, "previous_path")) || rawField(form, "path"),
          line,
          side,
          ...(start !== undefined && start < line && { start_line: start, start_side: side }),
        },
        "comment",
        "The comment was not added.",
      );
      return sent.error === undefined ? sent : refuse(sent.error);
    }
    case "reply": {
      const body = rawField(form, "body");
      const to = lineOf(form, "in_reply_to");
      if (!body.trim()) return { error: "Write a reply first." };
      if (to === undefined) return { error: "Unknown conversation." };
      return post("/comments", { body, in_reply_to: to }, "reply", "The reply was not added.");
    }
    case "resolve":
    case "unresolve": {
      const thread = lineOf(form, "thread_id");
      if (thread === undefined) return { error: "Unknown conversation." };
      const resolving = field(form, "intent") === "resolve";
      return send(
        context,
        request,
        resolving ? "PUT" : "DELETE",
        `${api}/threads/${thread}/resolution`,
        undefined,
        resolving ? "resolve" : "unresolve",
        "The conversation was not changed.",
      );
    }
    case "apply": {
      const comment = lineOf(form, "comment_id");
      if (comment === undefined) return { error: "Unknown suggestion." };
      return post(
        "/suggestions/apply",
        { comment_ids: [comment] },
        "apply",
        "The suggestion was not applied.",
      );
    }
    case "review":
      return submitReview(context, request, api, form);
    default:
      return { error: "Unknown action." };
  }
}

/** Loads the patches of the page `cursor` names, once the page is in the browser. */
function usePatches(
  page: string,
  cursor: string | null,
  headSha: string,
  mergeBaseSha: string,
  inlinePatches: PagePatches["patches"] | null | undefined,
): Patches {
  const comparison = `${page} ${cursor ?? ""} ${mergeBaseSha}..${headSha}`;
  const [read, setRead] = useState<{ of: string; patches: Patches } | null>(null);
  useEffect(() => {
    if (inlinePatches != null) {
      setRead({
        of: comparison,
        patches: {
          state: "loaded",
          byName: new Map(inlinePatches.map((p) => [p.filename, p.patch])),
        },
      });
      return;
    }
    setRead(null);
    const controller = new AbortController();
    const settle = (patches: Patches) => setRead({ of: comparison, patches });
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    fetch(`${page}/files/patches${query}`, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok || !res.headers.get("Content-Type")?.includes("application/json"))
          throw new Error(`status ${res.status}`);
        const body = (await res.json()) as PagePatches;
        // The first page follows the branches: a push to either since this page loaded
        // compares other commits, whose changes are not the ones listed.
        if (!sameComparison(body, { headSha, mergeBaseSha })) return settle({ state: "stale" });
        settle({
          state: "loaded",
          byName: new Map(body.patches.map((p) => [p.filename, p.patch])),
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) settle({ state: "failed" });
      });
    return () => controller.abort();
  }, [page, cursor, headSha, mergeBaseSha, comparison, inlinePatches]);
  // Patches of the comparison shown before are never drawn, or cached, as this one's.
  return read?.of === comparison ? read.patches : { state: "loading" };
}

/** True once `ref`'s element has come near the screen (and from then on). */
function useNearScreen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (near || !element) return;
    if (typeof IntersectionObserver === "undefined") return setNear(true);
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setNear(true);
      },
      { rootMargin: "800px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, near]);
  return near;
}

const LINES_UNCOUNTED: ReadonlySet<PatchOmitted> = new Set(["too_large", "budget"]);

function FileSection({
  file,
  index,
  count,
  patches,
  preview,
  viewed,
  threads,
  viewer,
  headSha,
  mergeBaseSha,
  diffStyle,
  refused,
}: {
  file: FileEntry;
  index: number;
  count: number;
  patches: Patches;
  preview: PatchStart | undefined;
  viewed: Viewed;
  threads: Thread[];
  viewer: string | null;
  headSha: string;
  mergeBaseSha: string;
  diffStyle: "unified" | "split";
  refused: RefusedLineComment | undefined;
}) {
  const body = useRef<HTMLElement>(null);
  const near = useNearScreen(body);
  const [pick, setPick] = useState<LinePick | null>(null);
  const [formOpen, setFormOpen] = useState(refused !== undefined);
  const onPick = useCallback((p: LinePick) => {
    setPick(p);
    setFormOpen(true);
  }, []);
  const patch = patchOf(patches, file.filename);
  const drawn = near && patch !== null;
  // Threads on lines the hunks show sit under those lines once drawn; the rest are listed.
  const inline = useMemo(() => {
    if (!drawn) return [];
    const shown = shownLines(patch);
    return threads.filter((t) => t.line !== null && isShown(shown, t.side, t.line));
  }, [drawn, patch, threads]);
  const listed = threads.filter((t) => !inline.includes(t));
  const canAct = viewer !== null;
  const headingId = `file-${index}-name`;
  return (
    <section className="file" id={`file-${index}`} aria-labelledby={headingId}>
      <header className="file-header">
        <h3 id={headingId} className="file-name">
          {file.previous_filename !== undefined && (
            <>
              <span className="path-folder">{shownPath(file.previous_filename)}</span> →{" "}
            </>
          )}
          <PathName path={file.filename} />
        </h3>
        <p className="file-facts">
          <FileStatus status={file.status} />
          <DiffStat additions={file.additions} deletions={file.deletions} />
          {file.approximate && (
            <span title="The comparison stopped early: these are right but may not be the shortest changes.">
              approximate
            </span>
          )}
          <ViewedCheckbox file={file.filename} viewed={viewed} />
          <span className="file-nav">
            {index > 0 && (
              <a href={`#file-${index - 1}`} title="Previous file" className="file-nav-previous">
                <span className="visually-hidden">Previous file</span>
              </a>
            )}
            {index < count - 1 && (
              <a href={`#file-${index + 1}`} title="Next file" className="file-nav-next">
                <span className="visually-hidden">Next file</span>
              </a>
            )}
          </span>
        </p>
      </header>
      {canAct && (
        <LineCommentForm
          path={file.filename}
          previousPath={file.previous_filename}
          headSha={headSha}
          mergeBaseSha={mergeBaseSha}
          pick={pick}
          open={formOpen}
          onToggle={setFormOpen}
          refused={refused}
        />
      )}
      <section
        ref={body}
        className="diff-body"
        aria-label={`Changes to ${file.filename}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must take focus, so the keyboard can scroll a wide diff.
        tabIndex={0}
      >
        <FileChanges
          file={file}
          patches={patches}
          preview={preview}
          near={near}
          threads={inline}
          viewer={viewer}
          canAct={canAct}
          headSha={headSha}
          mergeBaseSha={mergeBaseSha}
          diffStyle={diffStyle}
          onPick={onPick}
        />
      </section>
      {patch !== null && (
        <details className="patch-alternative">
          <summary>Changes as plain text</summary>
          <pre className="patch-text">{patch}</pre>
        </details>
      )}
      <AppliedSuggestion file={file.filename} />
      {canAct && threads.map((t) => <SentReply key={t.id} thread={t.id} />)}
      {listed.length > 0 && (
        <div className="threads">
          <h4>{drawn ? "Other comments on this file" : "Comments on this file"}</h4>
          {listed.map((t) => (
            <ThreadView key={t.id} thread={t} viewer={viewer} canAct={canAct} />
          ))}
        </div>
      )}
    </section>
  );
}

export default function PullFiles({ loaderData }: Route.ComponentProps) {
  const answer = useActionData<typeof action>();
  const [searchParams] = useSearchParams();
  // The viewer as last known: a session that could not be checked keeps it (and its drafts).
  const known = useRef(loaderData.viewer);
  if (loaderData.viewerKnown) known.current = loaderData.viewer;
  const viewer = known.current;
  const {
    owner,
    repo,
    pull,
    cursor,
    files,
    firstPatch,
    inlinePatches,
    headSha,
    mergeBaseSha,
    truncated,
    threads,
  } = loaderData;
  const diffStyle = searchParams.get("style") === "split" ? "split" : "unified";
  const pages = withStyle(loaderData.pages, diffStyle);
  const threadPages = withStyle(loaderData.threadPages, diffStyle);
  const page = pullPage(owner, repo, pull.number);
  const patches = usePatches(page, cursor, headSha, mergeBaseSha, inlinePatches);
  const paths = useMemo(() => files.map((f) => f.filename), [files]);
  const viewed = useViewed(viewedScope(owner, repo, pull.number, headSha), paths);
  const canReview = pull.state === "open" && viewer !== null;
  const viewedCount = viewed.files?.size ?? 0;
  const refused = answer?.lineComment?.viewer === viewer ? answer.lineComment : undefined;
  const unplaced =
    refused !== undefined && !files.some((f) => f.filename === refused.path) ? refused : undefined;
  const byPath = useMemo(() => {
    const map = new Map<string, Thread[]>();
    for (const t of threads) map.set(t.file, [...(map.get(t.file) ?? []), t]);
    return map;
  }, [threads]);
  const counted = files.filter((f) => !f.patch_omitted || !LINES_UNCOUNTED.has(f.patch_omitted));
  const uncounted = files.length - counted.length;
  const added = counted.reduce((sum, f) => sum + f.additions, 0);
  const removed = counted.reduce((sum, f) => sum + f.deletions, 0);
  const styleLink = (style: "unified" | "split") => styleHref(page, searchParams, style);
  return (
    <main className="wide pull-tab">
      <PullHeader
        owner={owner}
        repo={repo}
        pull={pull}
        viewer={viewer}
        viewerHandle={loaderData.viewerHandle}
        active="files"
      />
      <div className="files-toolbar">
        <p className="files-summary">
          <strong>
            {countOf(files.length, "file", "files")} changed
            {(pages.next || pages.first) && " on this page"}
          </strong>
          {counted.length === 0 && uncounted > 0 ? (
            <span>Changed lines not counted</span>
          ) : (
            <span className="files-stat">
              <span className="added">{countOf(added, "addition", "additions")}</span>,{" "}
              <span className="removed">{countOf(removed, "deletion", "deletions")}</span>
              {uncounted > 0 && `, not counting ${countOf(uncounted, "file", "files")}`}
            </span>
          )}
          <span className="muted">
            Comparing <code>{mergeBaseSha.slice(0, 7)}</code> (merge base) with{" "}
            <code>{headSha.slice(0, 7)}</code> (head)
          </span>
        </p>
        <FilterTabs
          label="Layout"
          tabs={[
            { to: styleLink("unified"), name: "Unified", current: diffStyle === "unified" },
            { to: styleLink("split"), name: "Split", current: diffStyle === "split" },
          ]}
        />
      </div>
      {answer?.error !== undefined && answer.lineComment === undefined && (
        <Message tone="error">{answer.error}</Message>
      )}
      {truncated && (
        <Message tone="warning" announce={false}>
          More than 3,000 files changed: only the first 3,000 are listed.
        </Message>
      )}
      {headSha !== pull.head.sha && (
        <Message tone="warning" announce={false}>
          These are the changes of an older head, <code>{headSha.slice(0, 7)}</code>: the pull
          request is now at <code>{pull.head.sha.slice(0, 7)}</code>. Comments and reviews here are
          of the older head. <Link to={`${page}/files`}>See the latest changes</Link>
        </Message>
      )}
      {(threadPages.next || threadPages.first) && (
        <p className="muted" role="note">
          Review comments are shown a batch at a time.
        </p>
      )}
      <Pager links={threadPages} label="Review comment" />
      {/* Drawn anew for another pull request or viewer: one's unsent comments never go as another's. */}
      <Drafts key={`${page}#${viewer ?? ""}`} viewer={viewer} page={page}>
        <UnplacedLineDrafts paths={paths} refused={unplaced} />
        {files.length === 0 ? (
          <p className="muted">No files changed.</p>
        ) : (
          <div>
            {canReview && (
              <div className="review-bar">
                <p>
                  {viewedCount} of {countOf(files.length, "file", "files")} viewed
                </p>
                <span className="review-progress" aria-hidden="true">
                  <span style={{ width: `${(100 * viewedCount) / files.length}%` }} />
                </span>
                <a className="button primary" href="#submit-review">
                  Submit review
                </a>
              </div>
            )}
            <div className="files-layout">
              <nav aria-label="Changed files" className="files-sidebar">
                <details open className="disclosure">
                  <summary>Files</summary>
                  <FileTree files={files} viewed={viewed} />
                </details>
              </nav>
              <div className="files-changes">
                <WindowVirtualizer>
                  {files.map((f, i) => (
                    <FileSection
                      key={f.filename}
                      file={f}
                      index={i}
                      count={files.length}
                      patches={patches}
                      preview={firstPatch?.filename === f.filename ? firstPatch : undefined}
                      viewed={viewed}
                      threads={byPath.get(f.filename) ?? []}
                      viewer={viewer}
                      headSha={headSha}
                      mergeBaseSha={mergeBaseSha}
                      diffStyle={diffStyle}
                      refused={refused?.path === f.filename ? refused : undefined}
                    />
                  ))}
                </WindowVirtualizer>
              </div>
            </div>
          </div>
        )}
      </Drafts>
      <Pager links={pages} label="Changed files" />
      {canReview && (
        // The review is of the head these changes are of, which may be older than the
        // pull request's (a later page keeps the comparison it started with).
        <div id="submit-review" tabIndex={-1}>
          <ReviewForm
            // Drawn anew for another viewer: one account's review is never sent as another's.
            key={viewer}
            headSha={headSha}
            isAuthor={pull.user.id === viewer}
            hidden={<input type="hidden" name="viewer" value={viewer} />}
          />
        </div>
      )}
    </main>
  );
}
