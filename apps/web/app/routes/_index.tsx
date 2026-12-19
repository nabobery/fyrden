import { Form, Link, redirect, useActionData } from "react-router";
import { ActionPanel } from "../components/action-panel.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { VisibilityTag } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { apiCall, apiGet, assertSameOrigin, readForm, signedInUser } from "../lib/api.server.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import { when } from "../lib/pulls.js";
import type { Repo, ReposPage } from "../lib/types.js";
import type { Route } from "./+types/_index";
import "./home.css";

export function meta(): Route.MetaDescriptors {
  return [{ title: "Fyrden" }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const user = await signedInUser(context, request);
  const url = new URL(request.url);
  if (!user) return { user: null, repos: [], pages: pageLinks(url, "cursor", null) };
  const page = await apiGet<ReposPage>(context, request, `/user/repos?${pageQuery(url, "cursor")}`);
  return { user, repos: page.repos, pages: pageLinks(url, "cursor", page.next_cursor) };
}

export async function action({ request, context }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  const name = String(form.get("name") ?? "").trim();
  const description = String(form.get("description") ?? "").trim();
  const made = await apiCall<Repo & { detail?: string }>(context, request, "POST", "/user/repos", {
    name,
  });
  if (made.status !== 201) return { error: made.body.detail ?? "The repository was not created." };
  if (description)
    await apiCall(context, request, "PATCH", `/repos/${made.body.owner}/${made.body.name}`, {
      description,
    });
  return redirect(`/${made.body.owner}/${made.body.name}`);
}

export default function Index({ loaderData }: Route.ComponentProps) {
  const failed = useActionData<typeof action>();
  if (!loaderData.user)
    return (
      <main className="landing">
        <h1>Fyrden</h1>
        <p className="landing-lead">Git hosting for people and their agents.</p>
        {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility). */}
        <ul role="list" className="landing-points">
          <li>Repositories, pull requests, issues and Actions runs in one place.</li>
          <li>Agents work through grants you give them and can take back.</li>
          <li>Runs on your own Cloudflare account.</li>
        </ul>
        <p>
          <a className="button landing-sign-in" href="/auth/sign-in?return_to=%2F">
            Sign in
          </a>
        </p>
      </main>
    );
  return (
    <main>
      <h1>Your repositories</h1>
      {loaderData.repos.length === 0 ? (
        <Message tone="info" announce={false}>
          No repositories yet.
        </Message>
      ) : (
        <div className="home-repos">
          <RuledList label="Repositories">
            {loaderData.repos.map((r) => (
              <RuledRow key={r.id} meta={<>created {when(r.created_at)}</>}>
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
      <ActionPanel titleId="new-repo" title="New repository">
        <Form method="post">
          <label htmlFor="name">Name</label>
          <input id="name" name="name" required pattern="[A-Za-z0-9._\-]{1,100}" />
          <label htmlFor="description">Description (optional)</label>
          <input id="description" name="description" maxLength={350} />
          <p className="action-panel-actions">
            <button className="primary" type="submit">
              Create
            </button>
          </p>
          {failed?.error && <Message tone="error">{failed.error}</Message>}
        </Form>
      </ActionPanel>
    </main>
  );
}
