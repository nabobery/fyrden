import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { OWNER, REPO, REPO_DESCRIPTION } from "../../ci/e2e/gallery-fixture.js";
import { see, visit, type WebStack } from "../../ci/e2e/web-stack.js";
import { agentSession, listToolNames, toolCountFor } from "../terminal/agent.ts";
import { ASK, conditional, FIXED_HEADERS, LAYERS } from "./atlas-stack.js";
import { type PaneLine, paneHtml, paneSay, stage } from "./stage.js";
import type { Cut, Frame } from "./timeline.js";

/** The browser's and the pane's size in CSS pixels; both are drawn at twice that. */
export const HERO = { browser: { width: 1180, height: 740 }, pane: { width: 500 }, scale: 2 };

export interface HeroRecording {
  readonly browser: readonly Frame[];
  readonly pane: readonly Frame[];
  readonly start: number;
  readonly end: number;
  readonly cuts: readonly Cut[];
  /** The conversation showing the stack and the agent's band, without the pointer: the social preview's frame. */
  readonly keyFrame: string;
}

const AGENT = "atlas-bot";
const SCOPES = ["metadata:read", "contents:write", "pull_requests:write"];

async function capture(page: Page, dir: string, size: { width: number; height: number }) {
  await mkdir(dir, { recursive: true });
  const frames: Frame[] = [];
  const writes: Promise<void>[] = [];
  let failed: unknown;
  await page.screencast.start({
    size,
    quality: 92,
    onFrame: ({ data, timestamp }) => {
      const file = join(dir, `${String(frames.length).padStart(5, "0")}.jpg`);
      frames.push({ file, at: timestamp });
      writes.push(
        writeFile(file, data).catch((error: unknown) => {
          failed ??= error;
        }),
      );
    },
  });
  return {
    frames,
    async stop() {
      await page.screencast.stop();
      await Promise.all(writes);
      if (failed !== undefined) throw failed;
    },
  };
}

const hold = (page: Page, ms: number) => page.waitForTimeout(ms);

async function smoothScroll(page: Page, top: number): Promise<void> {
  await page.evaluate((top) => {
    (globalThis as unknown as { scrollTo(o: object): void }).scrollTo({ top, behavior: "smooth" });
  }, top);
  await hold(page, 900);
}

async function scrollToShow(page: Page, selector: string, offset = 120): Promise<void> {
  const top = await page
    .locator(selector)
    .last()
    .evaluate(
      (el, offset) =>
        (el as unknown as { getBoundingClientRect(): { top: number } }).getBoundingClientRect()
          .top +
        (globalThis as unknown as { scrollY: number }).scrollY -
        offset,
      offset,
    );
  await smoothScroll(page, Math.max(0, top));
}

/**
 * Records the hero: atlas-bot opens a three-layer stack over MCP, ada reads it and asks for a
 * change, the agent pushes the fix and answers, and ada previews and lands the whole stack from
 * the conversation's Stack landing panel. The agent's calls and each merged layer are shown in a
 * pane of their own, recorded alongside.
 */
export async function recordHero(stack: WebStack, work: string): Promise<HeroRecording> {
  const repo = `/repos/${OWNER}/${REPO}`;
  const grant = await stack.rest<{ id: string }>("POST", "/grants", {
    agent: AGENT,
    scopes: SCOPES,
    repositories: [`${OWNER}/${REPO}`],
  });
  const { token: agentToken } = await stack.rest<{ token: string }>(
    "POST",
    `/agents/${AGENT}/tokens`,
    { type: "pat", expires_in_days: 1 },
  );
  const agent = await agentSession(stack.origin, agentToken, grant.id);
  const granted = await toolCountFor(stack.origin, stack.token);

  const { width, height } = HERO.browser;
  const scale = HERO.scale;
  const browser = await stack.open(
    { viewport: { width, height }, deviceScaleFactor: scale, colorScheme: "light" },
    stack.token,
  );
  const pane = await stack.open({
    viewport: { width: HERO.pane.width, height },
    deviceScaleFactor: scale,
    colorScheme: "dark",
  });
  const page = browser.page;
  const cuts: Cut[] = [];
  /** Runs `work` with its time left out of the video: nothing moves on screen meanwhile. */
  const offscreen = async <T>(work: () => Promise<T>): Promise<T> => {
    const from = Date.now();
    try {
      return await work();
    } finally {
      cuts.push({ from, to: Date.now() });
    }
  };
  const say = async (line: PaneLine, pause = 220) => {
    await paneSay(pane.page, line);
    await hold(page, pause);
  };
  const call = async <T>(tool: string, detail: string, args: Record<string, unknown>) => {
    const result = await offscreen(() => agent.call<T>(tool, args));
    await say({ kind: "call", tool, detail });
    return result;
  };

  try {
    await stage(
      pane.page,
      paneHtml(`${AGENT} · MCP`, `delegated by ${OWNER} · ${SCOPES.join(" ")} · ${OWNER}/${REPO}`),
    );
    await visit(page, `${stack.origin}/${OWNER}/${REPO}`);
    await see(page.getByText(REPO_DESCRIPTION, { exact: true })).toBeVisible();

    const browserFrames = await capture(page, join(work, "browser"), {
      width: width * scale,
      height: height * scale,
    });
    const paneFrames = await capture(pane.page, join(work, "pane"), {
      width: HERO.pane.width * scale,
      height: height * scale,
    });
    const showPointer = () =>
      page.screencast.showActions({
        cursor: "pointer",
        duration: 700,
        style: { title: "display: none" },
      });
    let actions = await showPointer();
    const start = Date.now();
    await hold(page, 900);

    const tools = (await offscreen(() => listToolNames(agent.client))).length;
    await say({ kind: "call", tool: "tools/list", detail: "" });
    await say({ kind: "result", text: `${tools} of ${granted} tools: what the grant allows` }, 700);
    let base = "main";
    let at = (
      await offscreen(() =>
        agent.call<{ commit: { sha: string } }>("get_branch", {
          owner: OWNER,
          repo: REPO,
          branch: "main",
        }),
      )
    ).commit.sha;
    const opened: { number: number; title: string; branch: string }[] = [];
    for (const layer of LAYERS) {
      await call("create_ref", `refs/heads/${layer.branch}`, {
        owner: OWNER,
        repo: REPO,
        ref: `refs/heads/${layer.branch}`,
        sha: at,
      });
      const committed = await call<{ commit: { sha: string } }>(
        "commit_files",
        Object.keys(layer.files).join(", "),
        {
          owner: OWNER,
          repo: REPO,
          branch: layer.branch,
          message: layer.title,
          changes: Object.entries(layer.files).map(([path, content]) => ({ path, content })),
        },
      );
      const pull = await call<{ number: number }>(
        "create_pull_request",
        `${layer.branch} → ${base}`,
        {
          owner: OWNER,
          repo: REPO,
          title: layer.title,
          head: layer.branch,
          base,
          body: layer.body,
        },
      );
      await say({ kind: "result", text: `#${pull.number} ${layer.title}` }, 300);
      opened.push({ number: pull.number, title: layer.title, branch: layer.branch });
      base = layer.branch;
      at = committed.commit.sha;
    }
    const [bottom, middle, top] = opened;
    if (!bottom || !middle || !top) throw new Error("the stack has three layers");

    await page.getByRole("link", { name: "Pull requests", exact: false }).first().click();
    await see(page.getByRole("link", { name: middle.title })).toBeVisible();
    await hold(page, 1_200);

    await page.getByRole("link", { name: middle.title }).click();
    await see(page.getByRole("navigation", { name: "Stack" })).toBeVisible();
    await see(page.locator('[data-by="agent"]').first()).toBeVisible();
    await hold(page, 1_500);
    await page.screencast.hideActions();
    const keyFrame = join(work, "key-frame.png");
    await page.screenshot({ path: keyFrame, scale: "device" });
    actions = await showPointer();
    await hold(page, 300);

    await scrollToShow(page, 'summary:has-text("Review changes")', 140);
    await page.locator("summary", { hasText: "Review changes" }).click();
    const changes = page.getByLabel("Request changes");
    if (await changes.isEnabled()) await changes.check();
    else await page.getByLabel("Comment", { exact: true }).check();
    await page.getByLabel(/Review comment/).click();
    await page.getByLabel(/Review comment/).pressSequentially(ASK, { delay: 22 });
    await hold(page, 400);
    await page.getByRole("button", { name: "Submit review" }).click();
    await see(page.getByText("Review submitted.")).toBeVisible();
    await hold(page, 1_000);

    await say({ kind: "note", text: `${OWNER} asks for a change on #${middle.number}` }, 500);
    const reviews = await call<{ reviews?: { state: string }[] }>(
      "list_reviews",
      `#${middle.number}`,
      { owner: OWNER, repo: REPO, pull_number: middle.number },
    );
    const asked = (reviews.reviews ?? []).at(-1)?.state ?? "COMMENTED";
    await say({
      kind: "result",
      text: `${asked.toLowerCase().replace("_", " ")}: keep Cache-Control on 304`,
    });
    const fix = await call<{ commit: { sha: string } }>("commit_files", "src/lib/conditional.ts", {
      owner: OWNER,
      repo: REPO,
      branch: middle.branch,
      message: "Keep Cache-Control on a 304",
      changes: [{ path: "src/lib/conditional.ts", content: conditional(FIXED_HEADERS) }],
    });
    await call("add_issue_comment", `#${middle.number}`, {
      owner: OWNER,
      repo: REPO,
      issue_number: middle.number,
      body: `Done in ${fix.commit.sha.slice(0, 7)}: the 304 now sends \`Cache-Control\` with its \`ETag\`.`,
    });
    await page.getByRole("link", { name: "Conversation" }).first().click();
    await see(page.getByText(/the 304 now sends/)).toBeVisible();
    await scrollToShow(page, '.thread-entry[data-by="agent"]', 260);
    await hold(page, 1_500);

    await smoothScroll(page, 0);
    const checkReadiness = page.getByRole("link", { name: "Check readiness" });
    const landing = page.getByRole("region", { name: "Stack landing" });
    const previewButton = landing.getByRole("button", { name: "Preview stack" });
    const landButton = landing.getByRole("button", { name: "Land stack" });
    await checkReadiness.hover();
    await offscreen(async () => {
      await checkReadiness.click();
      await see(previewButton).toBeVisible();
    });
    await hold(page, 300);
    await previewButton.hover();
    await offscreen(async () => {
      await previewButton.click();
      await see(landButton).toBeVisible();
    });
    await hold(page, 1_500);
    await landButton.hover();
    await say({ kind: "human", text: `${OWNER}  lands the stack from #${middle.number}` });
    await offscreen(async () => {
      await landButton.click();
      await see(landing).toContainText(/Land (running|paused|completed)/);
      for (;;) {
        const land = await stack.rest<{ state: string }>(
          "GET",
          `${repo}/pulls/${middle.number}/stack/land`,
        );
        if (land.state === "completed") break;
        if (land.state !== "running") throw new Error(`the land stopped: ${land.state}`);
        await hold(page, 200);
      }
      const refresh = landing.getByRole("link", { name: "Refresh progress" });
      if (await refresh.isVisible()) await refresh.click();
      await see(landing.getByText("Land completed", { exact: true })).toBeVisible();
    });
    await see(landing).toContainText(`Merged ${opened.length} of ${opened.length}`);
    await hold(page, 200);
    for (const layer of opened) {
      const pull = await offscreen(() =>
        stack.rest<{ merged: boolean }>("GET", `${repo}/pulls/${layer.number}`),
      );
      if (!pull.merged) throw new Error(`#${layer.number} did not merge`);
      await say({ kind: "result", text: `#${layer.number} merged into main` }, 300);
    }
    await smoothScroll(page, 0);
    await see(page.getByText("Merged", { exact: true }).first()).toBeVisible();
    await hold(page, 1_600);
    const end = Date.now();
    await actions.dispose();
    const stopped = await Promise.allSettled([browserFrames.stop(), paneFrames.stop()]);
    const refused = stopped.find((r) => r.status === "rejected");
    if (refused) throw refused.reason;
    return {
      browser: browserFrames.frames,
      pane: paneFrames.frames,
      start,
      end,
      cuts,
      keyFrame,
    };
  } finally {
    await agent.close();
    await browser.close();
    await pane.close();
  }
}
