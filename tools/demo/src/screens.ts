import type { Page } from "@playwright/test";
import { pullFilesDrawn, repoHomeDrawn, stackShown } from "../../ci/e2e/gallery-drawn.js";
import { type Atlas, OPEN_PULL_TITLE, OWNER, REPO } from "../../ci/e2e/gallery-fixture.js";
import { see } from "../../ci/e2e/web-stack.js";
import type { ScreenshotName } from "./contract.js";

export interface Screen {
  readonly name: ScreenshotName;
  readonly path: (atlas: Atlas) => string;
  /** The page's document title: what says it is this screen and not a sign-in or error page. */
  readonly title: (atlas: Atlas) => string;
  readonly signedIn: boolean;
  readonly drawn?: (page: Page) => Promise<void>;
  /** The capture ends below the last element this selects, else below the page's main content. */
  readonly until?: string;
  /** The capture ends here (CSS pixels from the top) if the content goes on further. */
  readonly maxHeight: number;
}

const R = `/${OWNER}/${REPO}`;
const IN_REPO = `${OWNER}/${REPO} · Fyrden`;

export const SCREENS: readonly Screen[] = [
  {
    name: "repo-home",
    signedIn: true,
    path: () => R,
    title: () => IN_REPO,
    drawn: repoHomeDrawn,
    maxHeight: 1500,
  },
  {
    name: "pull-conversation",
    signedIn: true,
    path: (a) => `${R}/pull/${a.pulls.open}`,
    title: (a) => `${OPEN_PULL_TITLE} · Pull request #${a.pulls.open} · ${IN_REPO}`,
    drawn: async (page) => {
      await stackShown(page);
      await see(page.locator('.thread-entry[data-by="agent"]').first()).toBeVisible();
    },
    until: '.thread-entry[data-by="agent"]',
    maxHeight: 1800,
  },
  {
    name: "pull-files",
    signedIn: true,
    path: (a) => `${R}/pull/${a.pulls.open}/files`,
    title: () => `Files · ${OPEN_PULL_TITLE} · ${IN_REPO}`,
    drawn: pullFilesDrawn,
    until: "section.file",
    maxHeight: 2000,
  },
  {
    name: "agents",
    signedIn: true,
    path: () => `${R}/agents`,
    title: () => `Agents · ${OWNER}/${REPO} · Fyrden`,
    drawn: (page) => see(page.locator(".repo-audit-action").first()).toBeVisible(),
    until: "li.ruled-row",
    maxHeight: 1100,
  },
  {
    name: "connect-agent",
    signedIn: true,
    path: () => "/settings/agents/connect",
    title: () => "Connect an agent · Fyrden",
    drawn: (page) => see(page.locator(".connect-snippet").first()).toBeVisible(),
    until: ".connect-warning",
    maxHeight: 1600,
  },
  {
    name: "docs",
    signedIn: false,
    path: () => "/docs",
    title: () => "Docs · Fyrden",
    maxHeight: 1300,
  },
];
