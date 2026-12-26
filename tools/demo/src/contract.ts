/** The README's screenshots, in the order it shows them. */
export const SCREENSHOT_NAMES = [
  "repo-home",
  "pull-conversation",
  "pull-files",
  "agents",
  "connect-agent",
  "docs",
] as const;

export type ScreenshotName = (typeof SCREENSHOT_NAMES)[number];
export type Scheme = "light" | "dark";

export const screenshotFile = (name: ScreenshotName, scheme: Scheme) =>
  `screenshot-${name}-${scheme}.png`;

/** Every file `pnpm demo:assets` writes into docs/assets: the paths the README and docs link. */
export const ASSET_FILES: readonly string[] = [
  "logo.svg",
  "logo-dark.svg",
  "hero.webp",
  "hero.gif",
  "hero.mp4",
  ...SCREENSHOT_NAMES.flatMap((name) => [
    screenshotFile(name, "light"),
    screenshotFile(name, "dark"),
  ]),
  "terminal-mcp.gif",
  "terminal-cli.gif",
  "social-preview.png",
];

/** What GitHub and the README can carry: animations' width and size, the social card's size. */
export const LIMITS = {
  animatedMaxWidth: 1280,
  animatedMaxBytes: 8 * 1024 * 1024,
  screenshotCssWidth: 1440,
  screenshotScale: 2,
  social: { width: 1280, height: 640 },
  heroSeconds: { min: 20, max: 32 },
} as const;

export const PITCH = "The code forge for humans and AI agents, on Cloudflare";
