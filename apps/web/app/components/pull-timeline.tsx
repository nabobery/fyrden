import type { ActorSummary } from "@fyrden/api-contract";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { type ActorRef, type ReviewState, when, whoActed } from "../lib/pulls.js";
import { type AgentOwner, Identity, Principal } from "./identity.js";
import { Markdown } from "./markdown.js";
import { Reactions, type Rollup } from "./reactions.js";
import "./pull-timeline.css";

export type TimelineItem =
  | {
      kind: "comment";
      id: number;
      at: number;
      author: ActorSummary;
      agents: ActorSummary[];
      body: string;
      edited: boolean;
      reactions: Rollup;
    }
  | {
      kind: "review";
      id: number;
      at: number;
      author: ActorSummary;
      agents: ActorSummary[];
      state: ReviewState;
      commit: string;
      body: string | null;
      dismissal: { by: ActorRef; message: string; at: number } | null;
    }
  | { kind: "closed" | "merged"; at: number; by: ActorRef | null; commit: string | null };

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

/** Whom an agent acts for directly, where the page knows that one's handle. */
function ownerOf(actor: ActorRef, viewer: string | null, viewerHandle: string | null | undefined) {
  const handle = typeof actor === "string" ? (actor === viewer ? viewerHandle : null) : actor.login;
  if (!handle || (typeof actor !== "string" && actor.type === "agent")) return undefined;
  return { handle, kind: "human" } satisfies AgentOwner;
}

/** Who did something: the agents that acted, the acting one first, then whom they acted for. */
export function Author({
  actor,
  agents,
  viewer,
  viewerHandle,
}: { actor: ActorRef; agents: readonly ActorSummary[] } & ViewerNames) {
  const owner = ownerOf(actor, viewer, viewerHandle);
  const last = agents.length - 1;
  const badged = owner !== undefined && agents[last]?.login != null;
  return (
    <span className="thread-author">
      {agents.map((agent, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: one agent may appear twice in a chain.
        <span key={`${i}-${agent.id}`} className="thread-agent">
          {badged && i === last && agent.login !== null ? (
            <span className="principal">
              <Identity kind="agent" handle={agent.login} actingFor={owner} />
            </span>
          ) : (
            <Principal actor={agent} viewer={viewer} />
          )}
          <span className="thread-via" aria-hidden={badged && i === last ? true : undefined}>
            acting for
          </span>
        </span>
      ))}
      {badged ? (
        <span className="thread-owner" aria-hidden="true">
          <Principal actor={actor} viewer={viewer} viewerHandle={viewerHandle} />
        </span>
      ) : (
        <Principal actor={actor} viewer={viewer} viewerHandle={viewerHandle} />
      )}
    </span>
  );
}

export function Stamp({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>{when(at)}</time>;
}

/** `byAgent` paints the entry as an agent's work. */
export function ThreadEntry({
  anchor,
  label,
  linked = false,
  byAgent = false,
  byline,
  children,
}: {
  anchor: string;
  label: string;
  linked?: boolean;
  byAgent?: boolean;
  byline: ReactNode;
  children: ReactNode;
}) {
  return (
    <li id={anchor} className="thread-entry" data-by={byAgent ? "agent" : undefined}>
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
              label={`Comment by ${whoActed(item.author, item.agents, viewer)}`}
              linked={linked === item.id}
              byAgent={item.agents.length > 0}
              byline={
                <>
                  <Author actor={item.author} agents={item.agents} {...names} />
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
              label={`Review by ${whoActed(item.author, item.agents, viewer)}`}
              byAgent={item.agents.length > 0}
              byline={
                <>
                  <Author actor={item.author} agents={item.agents} {...names} />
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
                  Dismissed by <Principal actor={item.dismissal.by} {...names} />{" "}
                  <Stamp at={item.dismissal.at} />: {item.dismissal.message}
                </p>
              )}
            </ThreadEntry>
          );
        return (
          <li key={item.kind} className="timeline-event" data-kind={item.kind}>
            <span>
              {item.kind === "merged" ? "Merged" : "Closed"}
              {item.by && (
                <>
                  {" "}
                  by <Principal actor={item.by} {...names} />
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
