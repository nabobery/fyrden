import { describe, expect, it } from "vitest";
import { ASSET_FILES, SCREENSHOT_NAMES, screenshotFile } from "../src/contract.js";
import { SCREENS } from "../src/screens.js";

// The README and the docs link these paths under docs/assets/: renaming one breaks them.
const CONTRACT = [
  "logo.svg",
  "logo-dark.svg",
  "hero.webp",
  "hero.gif",
  "hero.mp4",
  "screenshot-repo-home-light.png",
  "screenshot-repo-home-dark.png",
  "screenshot-pull-conversation-light.png",
  "screenshot-pull-conversation-dark.png",
  "screenshot-pull-files-light.png",
  "screenshot-pull-files-dark.png",
  "screenshot-agents-light.png",
  "screenshot-agents-dark.png",
  "screenshot-connect-agent-light.png",
  "screenshot-connect-agent-dark.png",
  "screenshot-docs-light.png",
  "screenshot-docs-dark.png",
  "terminal-mcp.gif",
  "terminal-cli.gif",
  "social-preview.png",
];

describe("the demo assets", () => {
  it("are exactly the files the README links", () => {
    expect([...ASSET_FILES].sort()).toEqual([...CONTRACT].sort());
    expect(new Set(ASSET_FILES).size).toBe(ASSET_FILES.length);
  });

  it("capture exactly the contract's screens, each in light and dark", () => {
    expect(SCREENS.map((s) => s.name)).toEqual([...SCREENSHOT_NAMES]);
    const shots = SCREENS.flatMap((s) => [
      screenshotFile(s.name, "light"),
      screenshotFile(s.name, "dark"),
    ]);
    expect(shots.every((file) => ASSET_FILES.includes(file))).toBe(true);
    expect(ASSET_FILES.filter((f) => f.startsWith("screenshot-")).sort()).toEqual(shots.sort());
  });

  it("open each screen on its own page of the seeded repository", () => {
    const atlas = { pulls: { open: 1, merged: 2, closed: 3 }, issue: 4 };
    expect(Object.fromEntries(SCREENS.map((s) => [s.name, s.path(atlas)]))).toEqual({
      "repo-home": "/ada/atlas",
      "pull-conversation": "/ada/atlas/pull/1",
      "pull-files": "/ada/atlas/pull/1/files",
      agents: "/ada/atlas/agents",
      "connect-agent": "/settings/agents/connect",
      docs: "/docs",
    });
  });
});
