import { type ReactNode, useEffect, useRef } from "react";
import { Form, Link, useNavigation } from "react-router";
import { countOf } from "../lib/counts.js";
import { repoHomePage } from "../lib/ref-pages.js";
import type { Repo } from "../lib/types.js";
import { useMenuDetails } from "../lib/use-menu-details.js";
import { CONNECT_AGENT_PATH, ConnectAgentSheet } from "./connect-agent-sheet.js";
import { AgentIcon, ForkIcon, StarIcon } from "./icons.js";
import "./repo-header.css";

const VISIBILITY: Readonly<Record<string, string>> = {
  public: "Public",
  internal: "Internal",
  private: "Private",
};

const TABS = [
  ["code", "", "Code"],
  ["commits", "/commits", "Commits"],
  ["issues", "/issues", "Issues"],
  ["pulls", "/pulls", "Pull requests"],
  ["actions", "/actions", "Actions"],
  ["releases", "/releases", "Releases"],
  ["watching", "/watching", "Watch"],
  ["agents", "/agents", "Agents"],
  ["settings", "/settings", "Settings"],
] as const;

export function VisibilityTag({ visibility }: { visibility: string }) {
  return (
    <span className="repo-visibility">
      {Object.hasOwn(VISIBILITY, visibility) ? VISIBILITY[visibility] : visibility}
    </span>
  );
}

export type RepoHeading = Pick<Repo, "owner" | "name"> & { visibility: Repo["visibility"] | null };

export function RepoHeader({
  repo,
  active,
  actions,
}: {
  repo: RepoHeading;
  active: (typeof TABS)[number][0];
  actions?: ReactNode;
}) {
  const base = `/${repo.owner}/${repo.name}`;
  const home = repoHomePage(repo.owner, repo.name);
  const tabs = useRef<HTMLElement>(null);
  useEffect(() => {
    const strip = tabs.current;
    const current = strip?.children[TABS.findIndex(([tab]) => tab === active)];
    if (!strip || !(current instanceof HTMLElement)) return;
    const reveal = () => {
      const focused = document.activeElement;
      const shown =
        focused instanceof HTMLElement && focused.parentElement === strip ? focused : current;
      const start = shown.offsetLeft;
      const end = start + shown.offsetWidth;
      if (start < strip.scrollLeft) strip.scrollLeft = start;
      else if (end > strip.scrollLeft + strip.clientWidth)
        strip.scrollLeft = end - strip.clientWidth;
    };
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [active]);
  return (
    <div className="repo-head">
      <div className="repo-title">
        <h1>
          <Link className="repo-owner" to={`/`}>
            {repo.owner}
          </Link>
          <span className="repo-slash"> / </span>
          <Link className="repo-name" to={home}>
            {repo.name}
          </Link>
        </h1>
        {repo.visibility !== null && <VisibilityTag visibility={repo.visibility} />}
        {actions && <div className="repo-actions">{actions}</div>}
      </div>
      <nav ref={tabs} aria-label="Repository" className="tab-strip">
        {TABS.map(([tab, path, label]) => (
          <Link
            key={tab}
            to={path === "" ? home : `${base}${path}`}
            aria-current={active === tab ? "page" : undefined}
          >
            {label}
          </Link>
        ))}
      </nav>
    </div>
  );
}

export type RepoIntent = "star" | "unstar" | "fork" | "generate";

function NameForm({
  viewer,
  intent,
  label,
  submit,
  defaultName,
}: {
  viewer: string;
  intent: RepoIntent;
  label: string;
  submit: string;
  defaultName: string;
}) {
  const id = `repo-${intent}-name`;
  return (
    <Form method="post" className="repo-action-form">
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="viewer" value={viewer} />
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name="name"
        required
        maxLength={100}
        autoComplete="off"
        spellCheck={false}
        defaultValue={defaultName}
      />
      <button type="submit" className="primary">
        {submit}
      </button>
    </Form>
  );
}

function ActionMenu({
  icon,
  label,
  children,
}: {
  icon: ReactNode;
  label: string;
  children: ReactNode;
}) {
  const menu = useMenuDetails();
  return (
    <details ref={menu} className="repo-action-menu">
      <summary className="button">
        {icon}
        {label}
      </summary>
      <div className="repo-action-panel">{children}</div>
    </details>
  );
}

function StarForm({
  viewer,
  intent,
  count,
}: {
  viewer: string;
  intent: "star" | "unstar";
  count: ReactNode;
}) {
  const pending = useNavigation().formData?.get("intent");
  return (
    <Form method="post" className="repo-star">
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="viewer" value={viewer} />
      <button
        type="submit"
        className="repo-action"
        disabled={pending === "star" || pending === "unstar"}
      >
        <StarIcon {...(intent === "unstar" && { className: "repo-starred" })} />
        {intent === "unstar" ? "Unstar" : "Star"}
        {count}
      </button>
    </Form>
  );
}

/** `starred` null is not known: both Star and Unstar are offered. `origin` is the page's origin as the server saw it. */
export function RepoActions({
  repo,
  viewer,
  starred,
  signIn,
  origin,
}: {
  repo: Pick<Repo, "owner" | "name" | "stargazers_count" | "is_template">;
  viewer: { id: string; handle: string } | null;
  starred: boolean | null;
  signIn: string;
  origin: string;
}) {
  const fullName = `${repo.owner}/${repo.name}`;
  const stars = (
    <>
      <span className="repo-action-count" aria-hidden="true">
        {repo.stargazers_count.toLocaleString("en")}
      </span>
      <span className="visually-hidden">{`, ${countOf(repo.stargazers_count, "star", "stars")}`}</span>
    </>
  );
  if (viewer === null)
    return (
      <>
        <Link
          className="button repo-action"
          to={`${CONNECT_AGENT_PATH}?repository=${encodeURIComponent(fullName)}`}
        >
          <AgentIcon />
          Connect agent
        </Link>
        <Link className="button repo-action" to={signIn}>
          <StarIcon />
          Star{stars}
        </Link>
        <Link className="button repo-action" to={signIn}>
          <ForkIcon />
          Fork
        </Link>
        {repo.is_template && (
          <Link className="button repo-action" to={signIn}>
            Use template
          </Link>
        )}
      </>
    );
  const ownName = viewer.handle.toLowerCase() === repo.owner.toLowerCase();
  return (
    <>
      <ConnectAgentSheet origin={origin} repository={fullName} />
      {starred !== false && (
        <StarForm viewer={viewer.id} intent="unstar" count={starred ? stars : null} />
      )}
      {starred !== true && <StarForm viewer={viewer.id} intent="star" count={stars} />}
      <ActionMenu icon={<ForkIcon />} label="Fork">
        <NameForm
          viewer={viewer.id}
          intent="fork"
          label="Name of your fork"
          submit="Fork"
          defaultName={ownName ? `${repo.name.slice(0, 95)}-fork` : repo.name}
        />
      </ActionMenu>
      {repo.is_template && (
        <ActionMenu icon={null} label="Use template">
          <NameForm
            viewer={viewer.id}
            intent="generate"
            label="Name of the new repository"
            submit="Create repository"
            defaultName=""
          />
          <p className="muted">
            It starts private, with this template's files as its first commit.
          </p>
        </ActionMenu>
      )}
    </>
  );
}
