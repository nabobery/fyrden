import type { ReactNode } from "react";
import { Link } from "react-router";
import { type ReviewState, when, who } from "../lib/pulls.js";
import { Principal } from "./identity.js";
import { Markdown } from "./markdown.js";
import { Reactions, type Rollup } from "./reactions.js";
import "./pull-timeline.css";

export type TimelineItem =
  | {
      kind: "comment";
      id: number;
      at: number;
      author: string;
      agents: string[];
      body: string;
      edited: boolean;
      reactions: Rollup;
    }
  | {
      kind: "review";
      id: number;
      at: number;
      author: string;
      agents: string[];
      state: ReviewState;
      commit: string;
      body: string | null;
      dismissal: { by: string; message: string; at: number } | null;
    }
  | { kind: "closed" | "merged"; at: number; by: string | null; commit: string | null };

const VERDICT_LABEL = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  COMMENTED: "Commented",
  DISMISSED: "Dismissed",
} as const satisfies Record<ReviewState, string>;

export function Verdict({ state }: { state: ReviewState }) {
  return (
    <span className="verdict" data-verdict={state.toLowerCase()}>
      {VERDICT_LABEL[state]}
    </span>
  );
}

/** The items in the order they happened (a stable sort: ties keep their given order). */
export function inOrder(items: TimelineItem[]): TimelineItem[] {
  return [...items].sort((a, b) => a.at - b.at);
}

export interface ViewerNames {
  viewer: string | null;
  viewerHandle?: string | null | undefined;
}

export function Author({
  id,
  agents,
  viewer,
  viewerHandle,
}: { id: string; agents: readonly string[] } & ViewerNames) {
  return (
    <span className="thread-author">
      <Principal id={id} viewer={viewer} viewerHandle={viewerHandle} />
      {agents.length > 0 && (
        <span className="thread-via">
          via{" "}
          {agents.map((agent, i) => (
            <span key={agent}>
              {i > 0 && ", "}
              <Principal id={agent} viewer={null} agent />
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

export function Stamp({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>{when(at)}</time>;
}

export function ThreadEntry({
  anchor,
  label,
  linked = false,
  byline,
  children,
}: {
  anchor: string;
  label: string;
  linked?: boolean;
  byline: ReactNode;
  children: ReactNode;
}) {
  return (
    <li id={anchor} className="thread-entry">
      <article className={linked ? "linked" : undefined} aria-label={label}>
        <header className="thread-byline">{byline}</header>
        {children}
      </article>
    </li>
  );
}

export function Thread({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
    <ol role="list" className="timeline" aria-label={label}>
      {children}
    </ol>
  );
}

export function Timeline({
  items,
  viewer,
  viewerHandle = null,
  react,
  linked = null,
  hidden,
}: {
  items: TimelineItem[];
  /** Fields every form sends (the viewer it was made for). */
  hidden?: ReactNode;
  react: { canReact: boolean; busy: boolean };
  /** The comment a permalink names, marked. */
  linked?: number | null;
} & ViewerNames) {
  const names = { viewer, viewerHandle };
  if (items.length === 0) return <p className="muted">No comments or reviews yet.</p>;
  return (
    <Thread label="Conversation">
      {items.map((item) => {
        if (item.kind === "comment")
          return (
            <ThreadEntry
              key={`c${item.id}`}
              anchor={`comment-${item.id}`}
              label={`Comment by ${who(item.author, viewer)}`}
              linked={linked === item.id}
              byline={
                <>
                  <Author id={item.author} agents={item.agents} {...names} />
                  <span>
                    commented {/* Its permalink: the page of comments that starts with it. */}
                    <Link to={`?comment=${item.id}#comment-${item.id}`}>
                      <Stamp at={item.at} />
                    </Link>
                    {item.edited && " (edited)"}
                  </span>
                </>
              }
            >
              <Markdown source={item.body} />
              <Reactions
                rollup={item.reactions}
                target={item.id}
                canReact={react.canReact}
                busy={react.busy}
                hidden={hidden}
              />
            </ThreadEntry>
          );
        if (item.kind === "review")
          return (
            <ThreadEntry
              key={`r${item.id}`}
              anchor={`review-${item.id}`}
              label={`Review by ${who(item.author, viewer)}`}
              byline={
                <>
                  <Author id={item.author} agents={item.agents} {...names} />
                  <Verdict state={item.state} />
                  <span>
                    at <code>{item.commit.slice(0, 7)}</code> <Stamp at={item.at} />
                  </span>
                </>
              }
            >
              {item.body && <Markdown source={item.body} />}
              {item.dismissal && (
                <p className="muted review-dismissal">
                  Dismissed by <Principal id={item.dismissal.by} {...names} />{" "}
                  <Stamp at={item.dismissal.at} />: {item.dismissal.message}
                </p>
              )}
            </ThreadEntry>
          );
        return (
          <li key={item.kind} className="timeline-event">
            <span>
              {item.kind === "merged" ? "Merged" : "Closed"}
              {item.by && (
                <>
                  {" "}
                  by <Principal id={item.by} {...names} />
                </>
              )}
              {item.commit && (
                <>
                  {" "}
                  as <code>{item.commit.slice(0, 7)}</code>
                </>
              )}{" "}
              <Stamp at={item.at} />
            </span>
          </li>
        );
      })}
    </Thread>
  );
}
