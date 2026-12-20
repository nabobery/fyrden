import { type FormEvent, type ReactNode, useEffect, useRef } from "react";
import { Form, Link, useActionData, useNavigation } from "react-router";
import { ActionPanel } from "../components/action-panel.js";
import { FilterTabs } from "../components/filter-tabs.js";
import {
  DraftDetails,
  type DraftEditors,
  type Drafts,
  fieldsOf,
  type Outcome,
  UnsentText,
  useBaseline,
  useDrafts,
} from "../components/kept-drafts.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { RepoHeader } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { StatusBadge } from "../components/status-badge.js";
import {
  apiCallBounded,
  apiGet,
  assertSameOrigin,
  bodyOf,
  checkSession,
  readForm,
} from "../lib/api.server.js";
import { type EditResult, type Scope, sameScope, type Written } from "../lib/edits.js";
import { editSender, NO_VERSION } from "../lib/edits.server.js";
import {
  dateOf,
  dueOf,
  excerpt,
  MILESTONE_FORM_MAX_BYTES,
  type Milestone,
  type MilestonesPage,
  milestoneApiPath,
  milestoneItems,
} from "../lib/milestones.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import { field, rawField, repoApiPath } from "../lib/pulls.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.milestones";
import "./repo.records.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Milestones · ${params.owner}/${params.repo} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const base = repoApiPath(params.owner, params.repo);
  const state = url.searchParams.get("state") === "closed" ? "closed" : "open";
  const [repo, page, session] = await Promise.all([
    apiGet<Repo>(context, request, base),
    apiCallBounded<MilestonesPage>(
      context,
      request,
      `${base}/milestones?state=${state}&${pageQuery(url, "cursor", 30)}`,
    ),
    checkSession(context, request),
  ]);
  const listed = bodyOf(page, request);
  return {
    repo,
    at: { owner: params.owner, repo: params.repo },
    state,
    milestones: listed.milestones,
    pages: pageLinks(url, "cursor", listed.next_cursor),
    viewer: session.state === "signed-in" ? session.user.id : null,
    viewerKnown: session.state !== "unknown",
  };
}

type MilestonesScope = Scope & { owner: string; repo: string; page: "milestones" };

const milestoneNumber = (form: FormData): number | null => {
  const value = field(form, "number");
  return /^[1-9][0-9]{0,14}$/.test(value) ? Number(value) : null;
};

function draftOf(form: FormData): Written | undefined {
  const fields = {
    title: field(form, "title"),
    due_on: field(form, "due_on"),
    description: rawField(form, "description"),
  };
  switch (field(form, "intent")) {
    case "create":
      return { fields };
    case "edit": {
      const number = milestoneNumber(form);
      return number === null ? undefined : { fields, target: number };
    }
    default:
      return undefined;
  }
}

export async function action({
  request,
  context,
  params,
}: Route.ActionArgs): Promise<EditResult<MilestonesScope>> {
  assertSameOrigin(request);
  const form = await readForm(request, MILESTONE_FORM_MAX_BYTES);
  // The form was made for one viewer: another signed in since (another tab) sends nothing.
  const sender = await editSender(
    context,
    request,
    form,
    (viewer): MilestonesScope => ({
      viewer,
      owner: params.owner,
      repo: params.repo,
      page: "milestones",
    }),
    draftOf,
  );
  if (sender.refused) return sender.refused;
  const { scope, expected, send, refuse } = sender;
  const base = repoApiPath(params.owner, params.repo);
  const intent = field(form, "intent");
  if (intent === "create" || intent === "edit") {
    const draft = draftOf(form);
    const title = field(form, "title");
    const due = dueOf(field(form, "due_on"));
    const description = rawField(form, "description");
    if (!title) return refuse("Give it a title.", draft);
    if (due === undefined) return refuse("That due date is no date.", draft);
    if (intent === "create")
      return send(
        "POST",
        `${base}/milestones`,
        { title, ...(due !== null && { due_on: due }), ...(description && { description }) },
        intent,
        "The milestone was not created.",
        draft,
      );
    const number = milestoneNumber(form);
    if (number === null) return { error: "No such milestone.", scope };
    if (!expected) return refuse(NO_VERSION, draft);
    return send(
      "PATCH",
      milestoneApiPath(base, number),
      { title, due_on: due, description: description || null, ...expected },
      intent,
      "The milestone was not changed.",
      draft,
    );
  }
  const number = milestoneNumber(form);
  if (number === null) return { error: "No such milestone.", scope };
  switch (intent) {
    case "close":
    case "reopen":
      return send(
        "PATCH",
        milestoneApiPath(base, number),
        { state: intent === "close" ? "closed" : "open" },
        intent,
        `The milestone was not ${intent === "close" ? "closed" : "reopened"}.`,
        undefined,
        number,
      );
    case "delete":
      return send(
        "DELETE",
        milestoneApiPath(base, number),
        undefined,
        intent,
        "The milestone was not deleted.",
        undefined,
        number,
      );
    default:
      return { error: "Unknown action.", scope };
  }
}

const DONE: Record<string, string> = {
  create: "Milestone created.",
  edit: "Milestone saved.",
  close: "Milestone closed.",
  reopen: "Milestone reopened.",
  delete: "Milestone deleted.",
};

type ActionData = Awaited<ReturnType<typeof action>> | undefined;

const EDITORS: DraftEditors = {
  ofDraft: (draft) => (draft.target === undefined ? "new-milestone" : `milestone-${draft.target}`),
  ofAnswer: (ok, target) => {
    if (ok === "create") return { editor: "new-milestone" };
    if ((ok === "edit" || ok === "delete") && target !== undefined)
      return { editor: `milestone-${target}`, gone: ok === "delete" };
    return undefined;
  },
};

function unsentLabel(editor: string, field: string): string {
  const what = editor === "new-milestone" ? "New milestone" : "Your edit of a milestone";
  if (field === "due_on") return `${what}: due date`;
  if (field === "description") return `${what}: description`;
  return what;
}

function MilestoneFields({
  id,
  shown,
}: {
  id: string;
  shown: { title: string; due_on: string; description: string };
}) {
  return (
    <>
      <label htmlFor={`${id}-title`}>Title</label>
      <input
        id={`${id}-title`}
        name="title"
        required
        maxLength={256}
        size={60}
        defaultValue={shown.title}
      />
      <label htmlFor={`${id}-due`}>Due date (optional, a day in UTC)</label>
      <input id={`${id}-due`} name="due_on" type="date" defaultValue={shown.due_on} />
      <label htmlFor={`${id}-description`}>Description (Markdown, optional)</label>
      <textarea
        id={`${id}-description`}
        name="description"
        className="short"
        defaultValue={shown.description}
      />
    </>
  );
}

const written = (event: FormEvent<HTMLFormElement>) =>
  fieldsOf(event, ["title", "due_on", "description"]);

function MilestoneEditor({
  milestone,
  own,
  busy,
  viewerField,
  drafts,
}: {
  milestone: Milestone;
  own: ActionData;
  busy: boolean;
  viewerField: ReactNode;
  drafts: Drafts;
}) {
  const editor = `milestone-${milestone.number}`;
  const draft = own?.draft?.target === milestone.number ? own.draft : undefined;
  const outcome: Outcome =
    own?.ok === "edit" && own.target === milestone.number
      ? { saved: true, version: own.version }
      : draft
        ? { saved: false, version: draft.version }
        : undefined;
  const kept = drafts.get(editor);
  const baseline = useBaseline(milestone.version, outcome, outcome && own, kept);
  const shown = draft ?? kept;
  return (
    <DraftDetails held={shown !== undefined} summary="Edit">
      <Form
        method="post"
        key={baseline.key}
        onInput={(event) => {
          baseline.onInput();
          drafts.write(editor, {
            fields: written(event),
            version: baseline.version,
            target: milestone.number,
          });
        }}
        onSubmit={() => {
          baseline.onSubmit();
          drafts.sent(editor);
        }}
      >
        <input type="hidden" name="intent" value="edit" />
        <input type="hidden" name="number" value={milestone.number} />
        <input type="hidden" name="version" value={baseline.version} />
        {viewerField}
        <MilestoneFields
          id={`milestone-${milestone.number}`}
          shown={{
            title: shown?.fields.title ?? milestone.title,
            due_on: shown?.fields.due_on ?? dateOf(milestone.due_on),
            description: shown?.fields.description ?? milestone.description ?? "",
          }}
        />
        <p>
          <button type="submit" disabled={busy}>
            Save milestone
          </button>
        </p>
      </Form>
    </DraftDetails>
  );
}

function MilestoneProgress({ milestone }: { milestone: Milestone }) {
  const total = milestone.open_issues + milestone.closed_issues;
  if (total === 0) return null;
  return (
    <span className="record-progress" aria-hidden="true">
      <span style={{ width: `${Math.floor((milestone.closed_issues * 100) / total)}%` }} />
    </span>
  );
}

function progress(milestone: Milestone): string {
  const total = milestone.open_issues + milestone.closed_issues;
  if (total === 0) return "Nothing in it yet";
  const done = Math.floor((milestone.closed_issues * 100) / total);
  return `${done}% complete · ${milestone.open_issues} open · ${milestone.closed_issues} closed`;
}

export default function Milestones({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const { repo, at, state, milestones, pages } = loaderData;
  // A failed session check keeps the viewer last known (its drafts with it); a confirmed one is taken.
  const known = useRef(loaderData.viewer);
  if (loaderData.viewerKnown) known.current = loaderData.viewer;
  const viewer = known.current;
  const manage = viewer !== null && repo.permissions?.push === true;
  const scope: MilestonesScope | undefined =
    viewer === null ? undefined : { viewer, owner: at.owner, repo: at.repo, page: "milestones" };
  // An answer is this page's only in its scope (a draft never shows under another viewer).
  const own =
    result?.scope === undefined || (scope && sameScope(result.scope, scope)) ? result : undefined;
  const drafts = useDrafts(
    `${at.owner}/${at.repo}:milestones:${viewer ?? "anonymous"}`,
    own,
    EDITORS,
  );
  const createForm = useRef<HTMLFormElement>(null);
  // Cleared after its milestone is created: back to what it starts from, the kept draft, which
  // holds only what was written while it was sent (if anything).
  useEffect(() => {
    if (own?.ok === "create") createForm.current?.reset();
  }, [own]);
  const viewerField = <input type="hidden" name="viewer" value={viewer ?? ""} />;
  const unsent = drafts
    .entries()
    .filter(
      ([editor]) =>
        !manage ||
        (editor !== "new-milestone" && !milestones.some((m) => `milestone-${m.number}` === editor)),
    );
  const newDraft =
    own?.draft && own.draft.target === undefined ? own.draft : drafts.get("new-milestone");
  const base = `/${repo.owner}/${repo.name}`;
  return (
    // Keyed by whose page it is: another viewer's starts with empty forms.
    <main key={`${at.owner}/${at.repo}:${viewer ?? "anonymous"}`}>
      <RepoHeader repo={repo} active="issues" />
      <FilterTabs
        label="Issues"
        tabs={[
          { to: `${base}/issues`, name: "Issues", current: false },
          { to: `${base}/labels`, name: "Labels", current: false },
          { to: `${base}/milestones`, name: "Milestones", current: true },
        ]}
      />
      <FilterTabs
        label="Filter milestones by state"
        tabs={[
          { to: `${base}/milestones`, name: "Open", current: state === "open" },
          { to: `${base}/milestones?state=closed`, name: "Closed", current: state === "closed" },
        ]}
      />
      {!loaderData.viewerKnown && (
        <p className="muted" role="status">
          Your session could not be checked just now; your drafts are kept.
        </p>
      )}
      {manage && (
        <ActionPanel titleId="manage-milestones" title="Manage milestones">
          <DraftDetails held={newDraft !== undefined} summary="New milestone">
            <Form
              method="post"
              ref={createForm}
              onInput={(event) => drafts.write("new-milestone", { fields: written(event) })}
              onSubmit={() => drafts.sent("new-milestone")}
            >
              <input type="hidden" name="intent" value="create" />
              {viewerField}
              <MilestoneFields
                id="new"
                shown={{
                  title: newDraft?.fields.title ?? "",
                  due_on: newDraft?.fields.due_on ?? "",
                  description: newDraft?.fields.description ?? "",
                }}
              />
              <p>
                <button type="submit" className="primary" disabled={busy}>
                  Create milestone
                </button>
              </p>
            </Form>
          </DraftDetails>
        </ActionPanel>
      )}
      {milestones.length === 0 ? (
        <Message tone="info" announce={false}>
          {pages.first ? "No more milestones." : `No ${state} milestones.`}
        </Message>
      ) : (
        <div className="records">
          <RuledList label="Milestones">
            {milestones.map((milestone) => (
              <RuledRow
                key={milestone.number}
                icon={
                  <StatusBadge tone={milestone.state === "open" ? "open" : "done"}>
                    {milestone.state === "open" ? "Open" : "Closed"}
                  </StatusBadge>
                }
                meta={
                  <Link to={milestoneItems(repo.owner, repo.name, milestone.number)}>
                    Issues and pull requests
                    <span className="visually-hidden"> in {milestone.title}</span>
                  </Link>
                }
              >
                <h2 className="record-title">{milestone.title}</h2>
                <span className="ruled-row-detail">
                  {milestone.due_on === null ? "No due date" : `Due ${dateOf(milestone.due_on)}`}
                  {" · "}
                  {progress(milestone)}
                </span>
                <MilestoneProgress milestone={milestone} />
                {milestone.description && (
                  <p className="record-description">{excerpt(milestone.description)}</p>
                )}
                {manage && (
                  <div className="record-editors">
                    <MilestoneEditor
                      milestone={milestone}
                      own={own}
                      busy={busy}
                      viewerField={viewerField}
                      drafts={drafts}
                    />
                    <Form method="post">
                      <input type="hidden" name="number" value={milestone.number} />
                      {viewerField}
                      <button
                        type="submit"
                        name="intent"
                        value={milestone.state === "open" ? "close" : "reopen"}
                        disabled={busy}
                      >
                        {milestone.state === "open" ? "Close milestone" : "Reopen milestone"}
                      </button>
                    </Form>
                    <details>
                      <summary>Delete</summary>
                      <Form method="post">
                        <input type="hidden" name="intent" value="delete" />
                        <input type="hidden" name="number" value={milestone.number} />
                        {viewerField}
                        <p className="muted">
                          Its issues and pull requests will be in no milestone.
                        </p>
                        <button type="submit" className="danger" disabled={busy}>
                          {`Delete milestone ${milestone.title}`}
                        </button>
                      </Form>
                    </details>
                  </div>
                )}
              </RuledRow>
            ))}
          </RuledList>
        </div>
      )}
      <Pager links={pages} label="Milestone" />
      <UnsentText
        unsent={unsent}
        drafts={drafts}
        why="the other state's list, another page, or it was deleted"
        label={unsentLabel}
      />
      {own?.error && <Message tone="error">{own.error}</Message>}
      {own?.ok && <Message tone="success">{DONE[own.ok] ?? "Done."}</Message>}
    </main>
  );
}
