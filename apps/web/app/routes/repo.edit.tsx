import { Form, redirect, useActionData } from "react-router";
import { CodePath } from "../components/code-path.js";
import { Message } from "../components/message.js";
import { branchRef } from "../components/ref-switcher.js";
import { RepoHeader } from "../components/repo-header.js";
import {
  apiCall,
  assertSameOrigin,
  bodyOf,
  readForm,
  signedInUser,
  signInRedirect,
} from "../lib/api.server.js";
import { readRepoHeading } from "../lib/repo-heading.server.js";
import { refAndPath } from "../lib/target.js";
import {
  type Contents,
  decodeText,
  encodePath,
  encodeText,
  withoutTrailingSlashes,
} from "../lib/types.js";
import type { Route } from "./+types/repo.edit";
import "./code.css";

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Edit ${loaderData?.path} · ${params.owner}/${params.repo} · Fyrden` }];
}

/** Content one write carries at most (the API's limit), in UTF-8 bytes. */
const MAX_CONTENT_BYTES = 4 * 1024 * 1024;
/** The editor's form at most: that content, URL-encoded (up to 3 bytes for each), and the rest. */
const EDIT_FORM_MAX_BYTES = 3 * MAX_CONTENT_BYTES + 64 * 1024;

const repoPath = (owner: string, repo: string) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

/**
 * Editing a file on a branch (or, with `?new=1`, adding one under the
 * path): one commit through the API's file write, signed by Fyrden.
 */
export async function loader({ request, context, params }: Route.LoaderArgs) {
  const { ref, path } = refAndPath(request);
  const adding = new URL(request.url).searchParams.get("new") === "1";
  if (adding)
    return {
      heading: await readRepoHeading(context, request, params.owner, params.repo),
      ref,
      path,
      adding,
      text: "",
      sha: null,
    };
  const [contentsRes, heading] = await Promise.all([
    apiCall<Contents>(
      context,
      request,
      "GET",
      `${repoPath(params.owner, params.repo)}/contents/${encodePath(path)}?ref=${encodeURIComponent(branchRef(ref))}`,
    ),
    readRepoHeading(context, request, params.owner, params.repo),
  ]);
  const contents = bodyOf(contentsRes, request);
  const text =
    contents.type === "file" && contents.encoding === "base64"
      ? decodeText(contents.content)
      : undefined;
  if (contents.type !== "file" || text === undefined)
    throw new Response("Only text files are edited here.", { status: 422 });
  return {
    heading,
    ref,
    path,
    adding,
    text,
    sha: contents.sha,
  };
}

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  if (!(await signedInUser(context, request))) throw signInRedirect(request);
  const form = await readForm(request, EDIT_FORM_MAX_BYTES);
  const { ref, path: dir } = refAndPath(request);
  const adding = form.get("adding") === "1";
  const name = String(form.get("name") ?? "").trim();
  const path = adding ? [withoutTrailingSlashes(dir), name].filter(Boolean).join("/") : dir;
  const message =
    String(form.get("message") ?? "").trim() || (adding ? `Add ${path}` : `Update ${path}`);
  const base = `${repoPath(params.owner, params.repo)}/contents/${encodePath(path)}`;
  const sha = String(form.get("sha") ?? "");
  if (form.get("intent") === "delete") {
    const removed = await apiCall<{ detail?: string }>(context, request, "DELETE", base, {
      message: `Delete ${path}`,
      sha,
      branch: ref,
    });
    if (removed.status !== 200)
      return { error: removed.body?.detail ?? "The file was not deleted." };
    return redirect(`/${params.owner}/${params.repo}`);
  }
  if (!path) return { error: "Name the file." };
  const content = String(form.get("content") ?? "");
  // Within the limit before it is encoded: a UTF-16 unit is at most 3 UTF-8 bytes.
  if (
    content.length * 3 > MAX_CONTENT_BYTES &&
    new TextEncoder().encode(content).length > MAX_CONTENT_BYTES
  )
    return { error: "The file is larger than 4 MiB; push it with git instead." };
  const written = await apiCall<{ detail?: string }>(context, request, "PUT", base, {
    message,
    content: encodeText(content),
    branch: ref,
    ...(sha && { sha }),
  });
  if (written.status !== 200 && written.status !== 201)
    return { error: written.body?.detail ?? "The file was not saved." };
  return redirect(
    `/${params.owner}/${params.repo}/blob/${encodeURIComponent(branchRef(ref))}/${encodePath(path)}`,
  );
}

export default function Edit({ loaderData }: Route.ComponentProps) {
  const failed = useActionData<typeof action>();
  const { heading, ref, path, adding, text, sha } = loaderData;
  return (
    <main>
      <RepoHeader repo={heading} active="code" />
      <div className="code-toolbar">
        <CodePath repo={heading} gitRef={ref} path={path} />
      </div>
      <h2 className="code-page-title">{adding ? "Add a file" : "Edit this file"}</h2>
      {failed?.error && <Message tone="error">{failed.error}</Message>}
      <Form method="post">
        <input type="hidden" name="adding" value={adding ? "1" : "0"} />
        {sha && <input type="hidden" name="sha" value={sha} />}
        {adding && (
          <>
            <label htmlFor="name">File name</label>
            <input id="name" name="name" required />
          </>
        )}
        <label htmlFor="content">Content</label>
        <textarea id="content" name="content" defaultValue={text} spellCheck={false} />
        <label htmlFor="message">Commit message</label>
        <input
          id="message"
          name="message"
          placeholder={adding ? "Add a file" : `Update ${path}`}
          size={60}
        />
        <p className="code-form-actions">
          <button className="primary" type="submit" name="intent" value="save">
            Commit
          </button>
          {!adding && (
            <button className="danger" type="submit" name="intent" value="delete">
              Delete file
            </button>
          )}
        </p>
      </Form>
    </main>
  );
}
