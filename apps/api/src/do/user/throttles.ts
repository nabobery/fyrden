import type { FeedEntry } from "@fyrden/domain";

/** Proposed values. */
export const NOTIFICATION_THROTTLES = {
  windowMs: 60 * 60_000,
  mentionsPerActor: 10,
  pushesPerRecipient: 500,
  /** Rows of ended mention windows one charge deletes at most. */
  prunePage: 8,
} as const;

export const withinWindow = (start: number, now: number) =>
  now >= start && now < start + NOTIFICATION_THROTTLES.windowMs;

/**
 * The actor root a mention is counted against: null for an entry that is
 * never throttled (the recipient's own action, P0, or neither a mention nor
 * its companion). A companion is the activity entry an event gives one it
 * mentions who takes part only for having been mentioned (`mentionEvents`:
 * the events of the mentions delivered with it); it notifies with its
 * mention, or not at all, and its mention's priority is P0 exactly when the
 * actor writes to the repository.
 */
export function mentionThrottleKey(
  entry: FeedEntry,
  mentionEvents: ReadonlySet<string>,
): string | null {
  const { recipient } = entry;
  if (recipient.silent || recipient.priority === "P0") return null;
  const companion =
    recipient.kind === "activity" &&
    recipient.reasons.length === 1 &&
    recipient.reasons[0] === "mentioned" &&
    entry.feed.actorTrust !== "write" &&
    mentionEvents.has(entry.eventKey);
  if (recipient.kind !== "mention" && !companion) return null;
  return entry.feed.actorRoot ?? entry.actor ?? "";
}

/**
 * Fixed hourly windows of the mentions a feed notified of, per actor root
 * (call within the feed's transactions). A window starts with the first
 * mention charged to it; a clock gone back before it starts a new one, so a
 * skewed clock never prolongs a suppression.
 */
export class MentionThrottle {
  constructor(private readonly sql: SqlStorage) {}

  allows(actor: string, now: number): boolean {
    const row = this.sql
      .exec<{ window_start: number; sent: number }>(
        "SELECT window_start, sent FROM mention_throttles WHERE actor = ?",
        actor,
      )
      .toArray()[0];
    return (
      row === undefined ||
      !withinWindow(row.window_start, now) ||
      row.sent < NOTIFICATION_THROTTLES.mentionsPerActor
    );
  }

  /** Counts one mention, and deletes a page of ended windows. */
  charge(actor: string, now: number): void {
    const { windowMs, prunePage } = NOTIFICATION_THROTTLES;
    this.sql.exec(
      `INSERT INTO mention_throttles (actor, window_start, sent) VALUES (?1, ?2, 1)
       ON CONFLICT (actor) DO UPDATE SET
         sent = CASE WHEN ?2 >= window_start AND ?2 < window_start + ?3 THEN sent + 1 ELSE 1 END,
         window_start =
           CASE WHEN ?2 >= window_start AND ?2 < window_start + ?3 THEN window_start ELSE ?2 END`,
      actor,
      now,
      windowMs,
    );
    this.sql.exec(
      `DELETE FROM mention_throttles WHERE actor IN (
         SELECT actor FROM mention_throttles WHERE window_start <= ?1 LIMIT ?2)`,
      now - windowMs,
      prunePage,
    );
  }
}
