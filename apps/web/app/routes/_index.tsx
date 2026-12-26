import { type MouseEvent, useRef, useState } from "react";
import { Form, Link, redirect, useActionData } from "react-router";
import { ActionPanel } from "../components/action-panel.js";
import { CoastScene } from "../components/coast-scene.js";
import { PlusIcon } from "../components/icons.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { VisibilityTag } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { apiCall, apiGet, assertSameOrigin, readForm, signedInUser } from "../lib/api.server.js";
import { cloudflareContext } from "../lib/cloudflare.server.js";
import { countOf } from "../lib/counts.js";
import { demoRepositoryOf } from "../lib/demo-repository.server.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import { when } from "../lib/pulls.js";
import type { Repo, ReposPage } from "../lib/types.js";
import type { Route } from "./+types/_index";
import "./home.css";

export function meta(): Route.MetaDescriptors {
  return [{ title: "Fyrden" }];
}

const NEW_REPOSITORY = "new";

export async function loader({ request, context }: Route.LoaderArgs) {
  const user = await signedInUser(context, request);
  const url = new URL(request.url);
  const newRepository = url.searchParams.get(NEW_REPOSITORY) === "1";
  url.searchParams.delete(NEW_REPOSITORY);
  if (!user)
    return {
      user: null,
      repos: [],
      pages: pageLinks(url, "cursor", null),
      newRepository,
      demo: demoRepositoryOf(context.get(cloudflareContext).env),
    };
  const page = await apiGet<ReposPage>(context, request, `/user/repos?${pageQuery(url, "cursor")}`);
  return {
    user,
    repos: page.repos,
    pages: pageLinks(url, "cursor", page.next_cursor),
    newRepository,
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  const name = String(form.get("name") ?? "").trim();
  const description = String(form.get("description") ?? "").trim();
  const made = await apiCall<Repo & { detail?: string }>(context, request, "POST", "/user/repos", {
    name,
    ...(description && { description }),
  });
  if (made.status !== 201)
    return { error: made.body.detail ?? "The repository was not created.", name, description };
  return redirect(`/${made.body.owner}/${made.body.name}`);
}

type Refused = { error: string; name: string; description: string };

function NewRepositoryForm({ refused }: { refused: Refused | undefined }) {
  return (
    <Form method="post" className="new-repository-form">
      <label htmlFor="name">Name</label>
      <input
        id="name"
        name="name"
        required
        pattern="[A-Za-z0-9._\-]{1,100}"
        defaultValue={refused?.name}
      />
      <label htmlFor="description">Description (optional)</label>
      <input
        id="description"
        name="description"
        maxLength={350}
        defaultValue={refused?.description}
      />
      {refused && <Message tone="error">{refused.error}</Message>}
      <p className="action-panel-actions">
        <button className="primary" type="submit">
          Create
        </button>
      </p>
    </Form>
  );
}

export default function Index({ loaderData }: Route.ComponentProps) {
  const refused = useActionData<typeof action>();
  const dialog = useRef<HTMLDialogElement>(null);
  const [openedHere, setOpenedHere] = useState(false);
  if (!loaderData.user) {
    const { demo } = loaderData;
    return (
      <main className="landing">
        <div className="landing-hero">
          <CoastScene />
          <div className="landing-copy">
            <h1>Fyrden</h1>
            <p className="landing-lead">Git hosting for people and their agents.</p>
            {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility). */}
            <ul role="list" className="landing-points">
              <li>
                <span className="landing-mark" data-kind="human" aria-hidden="true" />
                Repositories, pull requests, issues and Actions runs in one place.
              </li>
              <li>
                <span className="landing-mark" data-kind="agent" aria-hidden="true" />
                Agents work through grants you give them and can take back.
              </li>
              <li>
                <span className="landing-mark" data-kind="organization" aria-hidden="true" />
                Runs on your own Cloudflare account.
              </li>
            </ul>
            <p className="landing-actions">
              {demo && (
                <a
                  className="button primary landing-demo"
                  href={`/${encodeURIComponent(demo.owner)}/${encodeURIComponent(demo.name)}`}
                >
                  Open repository
                </a>
              )}
              <a
                className={`button${demo ? "" : " primary"} landing-sign-in`}
                href="/auth/sign-in?return_to=%2F"
              >
                Sign in
              </a>
            </p>
          </div>
        </div>
      </main>
    );
  }
  const inline = loaderData.newRepository || (refused !== undefined && !openedHere);
  const openDialog = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    const shown = dialog.current;
    if (!shown || typeof shown.showModal !== "function") return;
    event.preventDefault();
    if (!shown.open) shown.showModal();
    setOpenedHere(true);
    shown.querySelector<HTMLInputElement>("#name")?.focus();
  };
  return (
    <main>
      <div className="home-head">
        <h1>Your repositories</h1>
        <a
          className="button primary home-new-repository"
          href={`/?${NEW_REPOSITORY}=1`}
          onClick={openDialog}
        >
          <PlusIcon />
          New repository
        </a>
      </div>
      {inline && (
        <ActionPanel titleId="new-repo" title="New repository">
          <NewRepositoryForm refused={refused} />
        </ActionPanel>
      )}
      {loaderData.repos.length === 0 ? (
        <section className="home-empty" aria-labelledby="home-empty">
          <h2 id="home-empty">No repositories yet</h2>
          <p>
            Create one with New repository. Its page then shows the commands to push an existing
            repository to it, or you can add its first file there.
          </p>
        </section>
      ) : (
        <div className="home-repos">
          <RuledList label="Repositories">
            {loaderData.repos.map((r) => (
              <RuledRow
                key={r.id}
                meta={
                  <>
                    {r.stargazers_count > 0 && (
                      <>{countOf(r.stargazers_count, "star", "stars")} · </>
                    )}
                    created {when(r.created_at)}
                  </>
                }
              >
                <Link className="ruled-row-title" to={`/${r.owner}/${r.name}`}>
                  {r.full_name}
                </Link>{" "}
                <VisibilityTag visibility={r.visibility} />
                {r.fork && <span className="repo-visibility">Fork</span>}
                {r.description && <span className="ruled-row-detail">{r.description}</span>}
              </RuledRow>
            ))}
          </RuledList>
        </div>
      )}
      <Pager links={loaderData.pages} label="Repositories" />
      {!inline && (
        <dialog ref={dialog} className="panel new-repository" aria-labelledby="new-repo">
          <div className="new-repository-head">
            <h2 id="new-repo">New repository</h2>
            <button type="button" onClick={() => dialog.current?.close()}>
              Cancel
            </button>
          </div>
          <NewRepositoryForm refused={refused} />
        </dialog>
      )}
    </main>
  );
}
