// Live hints in a real browser against both Workers, with the deployment's
// live hints on: an open inbox shows a thread another person notified it
// of without being reloaded (read again after the hint, not only on
// connecting), and the page acknowledges what it heard. A socket closed for
// a refusal (its close stood in for: the deployment's allowance is not spent
// here) pauses the tab's live updates for the day, through a reload, or has
// them retried, and the page says so.
// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
import type { Locator, Page, Response } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  accessible,
  reload,
  see,
  startWebStack,
  statusOf,
  visit,
  type WebStack,
} from "./web-stack.js";

let stack: WebStack;
let page: Page;
const handle = "ada";
const name = "live";
let boToken = "";

const HEARD = 1;
const READ = 2;

async function boMentionsAdaOn(number: number): Promise<void> {
  await stack.rest(
    "POST",
    `/repos/${handle}/${name}/issues/${number}/comments`,
    { body: `@${handle} have a look` },
    boToken,
  );
}

/** The gap between a hint's reads: `LIVE_HUB.readGapMs` (apps/web/app/lib/live-hub.ts). */
const READ_GAP_MS = 10_000;

/** Moves `on`'s clock past the read gap until `shown` is visible: no held read is waited out. */
async function readUntil(on: Page, shown: Locator): Promise<void> {
  await see(async () => {
    await on.clock.fastForward(READ_GAP_MS);
    await see(shown).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 60_000 });
}

const isRead = (r: Response) =>
  new URL(r.url()).pathname === "/notifications.data" && r.request().method() === "GET";

beforeAll(async () => {
  stack = await startWebStack(handle, { vars: { FYRDEN_LIVE: "on" } });
  page = stack.page;
  // The page's own clock, from its next load: time still flows as usual, and a
  // test moves it ahead to a timer instead of waiting it out.
  await page.clock.install();
  await stack.rest("POST", "/user/repos", { name });
  await stack.rest("POST", `/repos/${handle}/${name}/issues`, { title: "Heard live" });
  await stack.rest("POST", `/repos/${handle}/${name}/issues`, { title: "Read live" });
  const bo = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "bo" });
  ({ token: boToken } = await stack.rest<{ token: string }>(
    "POST",
    `/admin/users/${bo.id}/tokens`,
    { type: "pat", scopes: [], expires_in_days: 1 },
  ));
  await stack.rest("PUT", `/repos/${handle}/${name}/collaborators/bo`, { permission: "push" });
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

describe("live hints", () => {
  it("bring a new thread into an open inbox, read after the hint, acknowledged", async () => {
    const { id: repoId } = await stack.rest<{ id: string }>("GET", `/repos/${handle}/${name}`);
    let reads = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/notifications.data") reads += 1;
    });
    // The read every connect makes, waited for from before it can start.
    const [socket] = await Promise.all([
      page.waitForEvent("websocket", { timeout: 30_000 }),
      page.waitForResponse(isRead, { timeout: 30_000 }),
      visit(page, `${stack.origin}/notifications`),
    ]);
    const heardThread = page.getByRole("listitem").filter({ hasText: "Heard live" });
    await see(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await see(heardThread).toHaveCount(0);
    expect(new URL(socket.url()).pathname).toBe("/api/notifications/live");
    let readsBeforeHint = 0;
    const heard = socket.waitForEvent("framereceived", {
      predicate: (frame) => {
        const hint = JSON.parse(String(frame.payload)) as {
          t?: string;
          streams?: { repo: string }[];
        };
        const ours = hint.t === "changed" && !!hint.streams?.some((s) => s.repo === repoId);
        if (ours) readsBeforeHint = reads;
        return ours;
      },
      timeout: 90_000,
    });
    // Every ack from now on: the page's clock still runs on its own, so on a
    // slow run its minute can pass before the test moves it.
    const acked = new Promise<string>((done) => {
      socket.on("framesent", (frame) => {
        if (String(frame.payload).includes('"t":"ack"')) done(String(frame.payload));
      });
    });
    const [frame] = await Promise.all([heard, boMentionsAdaOn(HEARD)]);
    const hint = JSON.parse(String(frame.payload)) as { n: number };
    await see(heardThread).toBeVisible({ timeout: 60_000 });
    expect(reads).toBeGreaterThan(readsBeforeHint);
    // A lone frame is acknowledged a minute after it came: the page's clock
    // moves that minute on, and the frame the page sends is the real one.
    await page.clock.fastForward(60_000);
    let deadline: NodeJS.Timeout | undefined;
    const sent = await Promise.race([
      acked,
      new Promise<never>((_, fail) => {
        // biome-ignore lint/style/noRestrictedGlobals: a deadline for failing, from the moment the minute has passed, not a wait: the frame itself settles the race.
        deadline = setTimeout(() => fail(new Error("no ack within 30 s of the minute")), 30_000);
      }),
    ]).finally(() => clearTimeout(deadline));
    const ack = JSON.parse(sent) as { t: string; n: number };
    expect(ack.n).toBeGreaterThanOrEqual(hint.n);
  }, 180_000);

  it("keeps what an action answered through the live rereads after it", async () => {
    const tab = await page.context().newPage();
    try {
      await Promise.all([
        tab.waitForResponse(isRead, { timeout: 30_000 }),
        visit(tab, `${stack.origin}/notifications`),
      ]);
      await boMentionsAdaOn(READ);
      const markRead = tab.getByRole("button", { name: "Mark read: Read live", exact: true });
      await readUntil(tab, markRead);
      await markRead.click();
      await see(statusOf(tab)).toHaveText("Marked read.");
      // Gone once the action's own revalidation is shown: a thread begun after that shows
      // only through a live hint's reread.
      await see(markRead).toBeHidden();
      const { number } = await stack.rest<{ number: number }>(
        "POST",
        `/repos/${handle}/${name}/issues`,
        { title: "Seen later" },
      );
      await boMentionsAdaOn(number);
      await readUntil(tab, tab.getByRole("button", { name: "Mark read: Seen later", exact: true }));
      await see(statusOf(tab)).toHaveText("Marked read.");
    } finally {
      await tab.close();
    }
  }, 180_000);

  it("pauses a tab's live updates for the day when its socket is refused for today, through a reload", async () => {
    const tab = await page.context().newPage();
    let refuse = true;
    await tab.routeWebSocket(/\/api\/notifications\/live\?/, (ws) => {
      if (refuse) ws.close({ code: 4413, reason: "live hints spent today's allowance" });
      else ws.connectToServer();
    });
    await visit(tab, `${stack.origin}/notifications`);
    const note = tab.getByRole("status").filter({ hasText: "Live updates are paused until" });
    await see(note).toHaveText(
      /^Live updates are paused until .+\. You can still refresh this page\.$/,
      { timeout: 30_000 },
    );
    await accessible(tab, "the inbox, its live updates paused");
    refuse = false;
    await reload(tab);
    await see(note).toBeVisible();
    await tab.close();
  }, 120_000);

  it("says live updates are retried when its socket is refused for now", async () => {
    const tab = await page.context().newPage();
    await tab.routeWebSocket(/\/api\/notifications\/live\?/, (ws) => {
      ws.close({ code: 4412, reason: "try again soon" });
    });
    await visit(tab, `${stack.origin}/notifications`);
    await see(
      tab.getByRole("status").filter({ hasText: "Live updates are temporarily unavailable" }),
    ).toHaveText("Live updates are temporarily unavailable. Retrying.", { timeout: 30_000 });
    await tab.close();
  }, 120_000);
});
