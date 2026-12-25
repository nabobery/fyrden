// `pnpm demo:assets`: rebuilds docs/assets from the seeded demo stack (tools/ci/e2e's web stack
// and gallery fixture). FYRDEN_DEMO_DIR writes elsewhere (absolute, or relative to the
// repository root); FYRDEN_DEMO_ONLY=logos,screenshots,hero,terminals rebuilds only those
// groups (the social preview goes with the hero); FYRDEN_DEMO_KEEP=1 keeps the scratch directory
// with the hero's frames and the tapes, which hold the local stack's tokens. Needs `pnpm --filter @fyrden/web build` first (turbo
// does it) and ffmpeg, img2webp and vhs on PATH.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Atlas, OWNER, seedAtlas } from "../../ci/e2e/gallery-fixture.js";
import { startWebStack, type WebStack } from "../../ci/e2e/web-stack.js";
import { logoSvg } from "../src/brand.js";
import { ASSET_FILES, LIMITS } from "../src/contract.js";
import { HERO, recordHero } from "../src/hero.js";
import { checkPrograms, encodeGif, encodeMp4, encodeWebp, probe } from "../src/media.js";
import { captureScreens } from "../src/screenshots.js";
import { socialPreview } from "../src/social.js";
import { recordCli, recordMcpSession } from "../src/terminals.js";
import { concatList } from "../src/timeline.js";
import { toolCountFor } from "../terminal/agent.ts";

const GROUPS = ["logos", "screenshots", "hero", "terminals"] as const;
type Group = (typeof GROUPS)[number];

const root = resolve(import.meta.dirname, "../../..");
const out = resolve(root, process.env.FYRDEN_DEMO_DIR ?? "docs/assets");
const only = (process.env.FYRDEN_DEMO_ONLY ?? "").split(",").filter(Boolean);
for (const group of only)
  if (!GROUPS.includes(group as Group))
    throw new Error(`FYRDEN_DEMO_ONLY names ${group}: the groups are ${GROUPS.join(", ")}`);
const wanted = (group: Group) => only.length === 0 || only.includes(group);
const needsStack = GROUPS.some((g) => g !== "logos" && wanted(g));

let work: string;
let stack: WebStack;
let atlas: Atlas;

beforeAll(async () => {
  await checkPrograms();
  work = await mkdtemp(join(tmpdir(), "fyrden-demo-"));
  await mkdir(out, { recursive: true });
  if (!needsStack) return;
  stack = await startWebStack(OWNER);
  atlas = await seedAtlas(stack);
}, 300_000);

afterAll(async () => {
  try {
    await stack?.stop();
  } finally {
    if (work && !process.env.FYRDEN_DEMO_KEEP) await rm(work, { recursive: true, force: true });
    else if (work) console.log(`kept ${work} (its tapes hold the stack's tokens)`);
  }
});

describe("the demo assets", () => {
  it.runIf(wanted("logos"))("draws the logos", async () => {
    await writeFile(join(out, "logo.svg"), logoSvg("light"));
    await writeFile(join(out, "logo-dark.svg"), logoSvg("dark"));
  });

  it.runIf(wanted("screenshots"))("captures the screenshots", async () => {
    await captureScreens(stack, atlas, out);
  });

  it.runIf(wanted("hero"))("records the hero, and draws the social preview from it", async () => {
    const hero = await recordHero(stack, join(work, "hero"));
    const { browser, pane, start, end, cuts } = hero;
    await writeFile(join(work, "browser.ffconcat"), concatList(browser, start, end, cuts));
    await writeFile(join(work, "pane.ffconcat"), concatList(pane, start, end, cuts));
    const height = HERO.browser.height * HERO.scale;
    const mp4 = join(out, "hero.mp4");
    await encodeMp4(
      [join(work, "pane.ffconcat"), join(work, "browser.ffconcat")],
      `[0:v]fps=30,scale=${HERO.pane.width * HERO.scale}:${height},setsar=1[p];` +
        `[1:v]fps=30,scale=${HERO.browser.width * HERO.scale}:${height},setsar=1[b];` +
        "[p][b]hstack=inputs=2,scale=1920:-2:flags=lanczos[v]",
      mp4,
    );
    const { seconds } = await probe(mp4);
    expect(seconds).toBeGreaterThanOrEqual(LIMITS.heroSeconds.min);
    expect(seconds).toBeLessThanOrEqual(LIMITS.heroSeconds.max);
    await encodeGif(mp4, join(out, "hero.gif"), LIMITS.animatedMaxWidth, 12);
    const frames = join(work, "webp");
    await mkdir(frames, { recursive: true });
    await encodeWebp(mp4, join(out, "hero.webp"), LIMITS.animatedMaxWidth, 15, frames);

    const key = browser.findLast((f) => f.at <= hero.keyFrameAt) ?? browser[0];
    if (!key) throw new Error("the hero has no frames");
    const launched = stack.page.context().browser();
    if (!launched) throw new Error("no browser");
    await writeFile(
      join(out, "social-preview.png"),
      await socialPreview(launched, await readFile(key.file)),
    );
  });

  it.runIf(wanted("terminals"))("records the MCP session and the CLI", async () => {
    const allTools = await toolCountFor(stack.origin, stack.token);
    await recordMcpSession(stack, work, join(out, "terminal-mcp.gif"), allTools);
    await recordCli(stack, work, join(out, "terminal-cli.gif"));
  });

  it.runIf(only.length === 0)(
    "leaves every asset the README links, within GitHub's limits",
    async () => {
      const sizes: string[] = [];
      for (const file of ASSET_FILES) {
        const { size } = await stat(join(out, file));
        sizes.push(`${file} ${(size / 1024).toFixed(0)} KiB`);
        if (/\.(gif|webp)$/.test(file)) {
          const meta = await sharp(join(out, file), {
            animated: true,
            limitInputPixels: false,
          }).metadata();
          expect(meta.width, file).toBeLessThanOrEqual(LIMITS.animatedMaxWidth);
          expect(meta.pages ?? 1, file).toBeGreaterThan(1);
          expect(size, file).toBeLessThan(LIMITS.animatedMaxBytes);
        }
        if (file.startsWith("screenshot-"))
          expect((await sharp(join(out, file)).metadata()).width, file).toBe(
            LIMITS.screenshotCssWidth * LIMITS.screenshotScale,
          );
      }
      const social = await sharp(join(out, "social-preview.png")).metadata();
      expect([social.width, social.height]).toEqual([LIMITS.social.width, LIMITS.social.height]);
      console.log(sizes.join("\n"));
    },
  );
});
