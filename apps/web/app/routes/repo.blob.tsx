import type { getCodeOwnersErrors, Output } from "@fyrden/api-contract";
import { useRef } from "react";
import { data, Link, redirect } from "react-router";
import { CopyButton, copyText } from "../components/code-menu.js";
import { CodePath, shownName } from "../components/code-path.js";
import { FileFinder } from "../components/file-finder.js";
import { FilePreview } from "../components/file-preview.js";
import { GoToLine, NumberedFile } from "../components/file-view.js";
import { Markdown } from "../components/markdown.js";
import { branchOf, RefSwitcher } from "../components/ref-switcher.js";
import { RepoHeader } from "../components/repo-header.js";
import { useViewer } from "../components/run-ui.js";
import { SignInPrompt } from "../components/sign-in-prompt.js";
import {
  apiCall,
  asksToSignIn,
  bodyOf,
  hasSessionCookie,
  type Problem,
  signInRedirect,
  signInUrl,
} from "../lib/api.server.js";
import { countOf } from "../lib/counts.js";
import { type FileState, fileState, gotoTarget, rawBytesUrl } from "../lib/file-view.js";
import { dirOf } from "../lib/markdown-place.js";
import { type FilePreviewState, previewOf, previewUrl } from "../lib/raster.js";
import { readRefChoices } from "../lib/refs.server.js";
import { readRepoHeading } from "../lib/repo-heading.server.js";
import { pageUrl, refAndPath } from "../lib/target.js";
import { type Contents, encodePath } from "../lib/types.js";
import type { Route } from "./+types/repo.blob";
import "./code.css";

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `${loaderData?.path} · ${params.owner}/${params.repo} · Fyrden` }];
}

/** Where GitHub reads a CODEOWNERS file, the first that holds one in effect. */
const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

type CodeOwnersErrors = Output<typeof getCodeOwnersErrors>;

type CodeOwnersNotesData =
  | { kind: "errors"; errors: CodeOwnersErrors["errors"]; truncated: boolean }
  | { kind: "elsewhere"; path: string }
  | { kind: "moved" }
  | { kind: "unavailable" }
  | null;

async function fetchCodeOwnersErrors(
  context: Parameters<typeof apiCall>[0],
  request: Request,
  base: string,
  ref: string,
): Promise<CodeOwnersErrors | "unavailable" | null> {
  let answer: Awaited<ReturnType<typeof apiCall<CodeOwnersErrors>>>;
  try {
    answer = await apiCall<CodeOwnersErrors>(
      context,
      request,
      "GET",
      `${base}/codeowners/errors?ref=${encodeURIComponent(ref)}`,
    );
  } catch {
    return "unavailable";
  }
  if (answer.status === 404) return null;
  if (answer.status !== 200) return "unavailable";
  if (!answer.body.file) return null;
  return answer.body;
}

function codeOwnersOf(
  loaded: CodeOwnersErrors | "unavailable" | null,
  path: string,
  sha: string,
): CodeOwnersNotesData {
  if (loaded === null) return null;
  if (loaded === "unavailable") return { kind: "unavailable" };
  if (loaded.file.path !== path) return { kind: "elsewhere", path: loaded.file.path };
  if (loaded.file.sha !== sha) return { kind: "moved" };
  return { kind: "errors", errors: loaded.errors, truncated: loaded.truncated === true };
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const { ref, path } = refAndPath(request);
  const base = `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`;
  const page = pageUrl(new URL(request.url));
  const goto = page.searchParams.has("goto");
  const readHeading = () => readRepoHeading(context, request, params.owner, params.repo);
  const fetchContents = () =>
    apiCall<Contents | Problem>(
      context,
      request,
      "GET",
      `${base}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`,
    );
  const [answer, waveHeading, waveRefs, codeOwnersErrors] = goto
    ? [await fetchContents(), null, null, null]
    : await Promise.all([
        fetchContents(),
        readHeading(),
        readRefChoices(context, request, params.owner, params.repo),
        CODEOWNERS_PATHS.includes(path) ? fetchCodeOwnersErrors(context, request, base, ref) : null,
      ]);
  if (asksToSignIn(answer, request)) throw signInRedirect(request);
  // A commit that deleted a file links here from its history, so this page leads back to it.
  if (answer.status === 404) {
    const [heading, refs] =
      (answer.body as Problem | null)?.code === "repo_not_found"
        ? [{ owner: params.owner, name: params.repo, visibility: null, defaultBranch: null }, null]
        : waveHeading !== null
          ? [waveHeading, waveRefs]
          : await Promise.all([
              readHeading(),
              readRefChoices(context, request, params.owner, params.repo),
            ]);
    return data(
      {
        kind: "missing" as const,
        heading,
        refs,
        owner: heading.owner,
        repo: heading.name,
        ref,
        path,
      },
      { status: 404 },
    );
  }
  const contents = bodyOf(answer, request) as Contents;
  if (contents.type === "dir")
    throw redirect(
      `/${params.owner}/${params.repo}/tree/${encodeURIComponent(ref)}/${encodePath(path)}`,
    );
  const markdown = /\.(md|markdown)$/i.test(path);
  const file = fileState(contents, page.searchParams, { markdown });
  if (goto) throw redirect(gotoTarget(page, file.state === "text" ? file.totalLines : null));
  const heading = waveHeading ?? (await readHeading());
  const refs = waveRefs;
  const codeOwners =
    contents.type === "file" ? codeOwnersOf(codeOwnersErrors, path, contents.sha) : null;
  return {
    heading,
    refs,
    owner: heading.owner,
    repo: heading.name,
    ref,
    path,
    codeOwners,
    kind: contents.type,
    size: contents.type === "file" ? contents.size : null,
    file,
    // Bytes that decode as text are shown as text, though they start like an image: a browser
    // draws text with a GIF's header as a blank image. PNG and JPEG never decode so; a GIF with
    // no frames or no final NUL can, and is left to Raw.
    preview: shownPreview(
      contents.type === "file" && file.state !== "text" && file.state !== "markdown"
        ? previewOf(contents, path)
        : null,
      request,
    ),
    signIn: signInUrl(request),
    // Rendered in the browser (see components/markdown.tsx), with its links into the repository.
    markdownAt:
      file.state === "markdown"
        ? {
            base: `/${heading.owner}/${heading.name}`,
            ref: encodeURIComponent(ref),
            dir: dirOf(path),
            rawImages: hasSessionCookie(request),
          }
        : null,
  };
}

/**
 * A preview the page can draw: an image's bytes come from the raw endpoint,
 * which needs a role, so a visitor without the session is asked to sign in
 * in its place.
 */
function shownPreview(
  preview: FilePreviewState | null,
  request: Request,
): FilePreviewState | { readonly kind: "image-sign-in" } | null {
  return preview?.kind === "image" && !hasSessionCookie(request)
    ? { kind: "image-sign-in" }
    : preview;
}

const MESSAGES: Partial<Record<FileState["state"], string>> = {
  empty: "This file is empty.",
  binary: "This is a binary file.",
  undecodable: "This file isn't valid UTF-8.",
  "too-large": "This file is too large to show here.",
  "too-large-for-raw": "This file is too large to view or download here.",
};

export default function Blob({ loaderData }: Route.ComponentProps) {
  const viewer = useViewer();
  const jumpToLine = useRef<((line: number | null) => void) | null>(null);
  if (loaderData.kind === "missing") {
    const { heading, refs, owner, repo, ref, path } = loaderData;
    const history = `/${owner}/${repo}/commits/${encodeURIComponent(ref)}/${encodePath(path)}`;
    return (
      <main className="wide">
        <RepoHeader repo={heading} active="code" />
        <div className="code-toolbar">
          <div className="code-toolbar-place">
            <RefSwitcher
              owner={owner}
              repo={repo}
              current={ref}
              choices={refs}
              defaultBranch={heading.defaultBranch}
              hrefOf={(name) =>
                `/${owner}/${repo}/blob/${encodeURIComponent(name)}/${encodePath(path)}`
              }
            />
            <CodePath repo={heading} gitRef={ref} path={path} />
          </div>
        </div>
        <h2>Not found</h2>
        <p>
          This file doesn't exist at <code>{ref}</code>.
        </p>
        <p>
          <Link to={history}>See this path's history</Link>
          {" · "}
          <Link to={`/${owner}/${repo}/tree/${encodeURIComponent(ref)}`}>
            See the top of <code>{ref}</code>
          </Link>
        </p>
      </main>
    );
  }
  const {
    heading,
    refs,
    owner,
    repo,
    ref,
    path,
    kind,
    size,
    file,
    preview,
    markdownAt,
    codeOwners,
    signIn,
  } = loaderData;
  const base = `/${owner}/${repo}`;
  const at = `${encodeURIComponent(ref)}/${encodePath(path)}`;
  const branch = branchOf(ref, refs, heading.defaultBranch);
  const raw = rawBytesUrl(owner, repo, ref, path);
  const message = MESSAGES[file.state];
  const facts = [
    file.state === "text" ? countOf(file.totalLines, "line", "lines") : null,
    size !== null ? countOf(size, "byte", "bytes") : null,
  ]
    .filter((fact) => fact !== null)
    .join(" · ");
  return (
    <main className="wide">
      <RepoHeader repo={heading} active="code" />
      <div className="code-toolbar">
        <div className="code-toolbar-place">
          <RefSwitcher
            owner={owner}
            repo={repo}
            current={ref}
            choices={refs}
            defaultBranch={heading.defaultBranch}
            hrefOf={(name) => `${base}/blob/${encodeURIComponent(name)}/${encodePath(path)}`}
          />
          <CodePath repo={heading} gitRef={ref} path={path} />
        </div>
        <div className="code-toolbar-actions">
          <FileFinder owner={owner} repo={repo} gitRef={ref} />
        </div>
      </div>
      <div className="file-bar">
        <h2 className="file-bar-title">
          <span className="file-bar-name">{shownName(path.slice(path.lastIndexOf("/") + 1))}</span>
          {facts && <span className="file-bar-facts">{facts}</span>}
        </h2>
        <div className="file-bar-actions">
          {file.state === "text" && (
            <GoToLine
              file={file}
              at={`${base}/blob/${at}`}
              onGoTo={(line) => {
                if (!jumpToLine.current) return false;
                jumpToLine.current(line);
                return true;
              }}
            />
          )}
          {file.state === "text" && (viewer !== null || file.whole) && (
            <CopyButton
              key={`${owner}/${repo}/${ref}/${file.commit}/${path}`}
              what="file"
              write={
                viewer === null
                  ? copyText(file.text + file.finalEnding)
                  : copyRaw(rawBytesUrl(owner, repo, file.commit ?? ref, path))
              }
            />
          )}
          {kind === "file" && file.state !== "too-large-for-raw" && (
            <a className="button" href={raw}>
              {viewer === null ? "Sign in for raw" : "Raw"}
            </a>
          )}
          {branch !== null &&
            viewer !== null &&
            (file.state === "text" || file.state === "markdown" || file.state === "empty") && (
              <Link
                className="button"
                to={`${base}/edit/${encodeURIComponent(branch)}/${encodePath(path)}`}
              >
                Edit
              </Link>
            )}
          {file.state === "markdown" && (
            <a className="button" href={`${base}/blob/${at}?plain=1`}>
              Source
            </a>
          )}
          <Link className="button" to={`${base}/commits/${at}`}>
            History
          </Link>
          {kind === "file" && (
            <Link className="button" to={`${base}/blame/${at}`}>
              Blame
            </Link>
          )}
        </div>
      </div>
      {codeOwners && <CodeOwnersNotes notes={codeOwners} owner={owner} repo={repo} gitRef={ref} />}
      {preview?.kind === "image" ? (
        <FilePreview
          src={previewUrl(base, preview.commit, path)}
          alt={path}
          width={preview.width}
          height={preview.height}
        />
      ) : preview?.kind === "image-sign-in" ? (
        <SignInPrompt signIn={signIn} to="to preview this image." />
      ) : preview?.kind === "image-too-large" ? (
        <p className="muted">This image is too large to preview.</p>
      ) : file.state === "symlink" ? (
        <p>
          A symbolic link to <code>{file.target}</code>.
        </p>
      ) : file.state === "submodule" ? (
        <p>
          A submodule at commit <code>{file.sha}</code>.
        </p>
      ) : file.state === "markdown" && markdownAt !== null ? (
        <div className="panel">
          <Markdown source={file.source} at={markdownAt} />
        </div>
      ) : file.state === "text" ? (
        <NumberedFile
          // Another file or commit: its selection and drawing start over.
          key={`${file.sha}/${path}/${file.plain}`}
          file={file}
          owner={owner}
          repo={repo}
          gitRef={ref}
          path={path}
          at={`${base}/blob/${at}`}
          canReadRaw={viewer !== null}
          jumpRef={jumpToLine}
        />
      ) : (
        <p className="muted">{message}</p>
      )}
    </main>
  );
}

/**
 * The read is the clipboard item's promise, so Safari still counts the write as the click's
 * (verified: https://webkit.org/blog/10855/async-clipboard-api/).
 */
const copyRaw = (raw: string) => () => {
  const text = fetch(raw).then(async (answer) => {
    if (!answer.ok) throw new Error(`Raw answered ${answer.status}`);
    return answer.text();
  });
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write)
    return text.then((copied) => navigator.clipboard.writeText(copied));
  return navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
};

function CodeOwnersNotes({
  notes,
  owner,
  repo,
  gitRef,
}: {
  notes: NonNullable<CodeOwnersNotesData>;
  owner: string;
  repo: string;
  gitRef: string;
}) {
  if (notes.kind === "elsewhere")
    return (
      <p className="panel muted">
        {"Not the CODEOWNERS file in effect here: "}
        <Link to={`/${owner}/${repo}/blob/${encodeURIComponent(gitRef)}/${encodePath(notes.path)}`}>
          <code>{notes.path}</code>
        </Link>
        {" is (GitHub reads .github/, the root, then docs/)."}
      </p>
    );
  if (notes.kind === "unavailable")
    return <p className="panel muted">This file's CODEOWNERS errors could not be read just now.</p>;
  if (notes.kind === "moved")
    return (
      <p className="panel muted">
        {`${gitRef} moved while this page was read: reload it to see this file's errors.`}
      </p>
    );
  return (
    <section className="panel" aria-labelledby="codeowners-errors">
      <h2 id="codeowners-errors">CODEOWNERS errors</h2>
      {notes.errors.length === 0 ? (
        <p className="muted">None: every line is valid.</p>
      ) : (
        <ul className="label-list" aria-label="Errors">
          {notes.errors.map((error, at) => (
            // In line order, never reordered: one line may hold two alike.
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list
            <li key={at}>
              <p>
                <strong>{error.line === 0 ? "The file" : `Line ${error.line}`}</strong>
                {`: ${error.message}`} <span className="muted">{`(${error.kind})`}</span>
              </p>
              {error.source && (
                <pre>
                  <code>{error.source}</code>
                </pre>
              )}
              {error.suggestion && <p className="muted">{`Did you mean: ${error.suggestion}`}</p>}
            </li>
          ))}
        </ul>
      )}
      {notes.truncated && (
        <p className="muted">More errors than one page holds: these are the first.</p>
      )}
    </section>
  );
}
