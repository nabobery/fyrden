import type { Browser } from "@playwright/test";
import { FJORD } from "../../../apps/web/app/lib/fjord.js";
import { logoSvg } from "./brand.js";
import { LIMITS, PITCH } from "./contract.js";
import { compressPng } from "./media.js";
import { STAGE, stage, stageFonts } from "./stage.js";

const dark = FJORD.dark;

/** GitHub's social preview card: the logo, the pitch, and a frame of the hero cropped beside them. */
export async function socialPreview(browser: Browser, heroFrame: Buffer): Promise<Buffer> {
  const { width, height } = LIMITS.social;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
${stageFonts}
html, body { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden; }
body { background: ${dark.chrome.mast}; color: ${dark.chrome.mastFg}; font-family: "Fyrden Sans", sans-serif; position: relative; }
.copy { position: absolute; left: 72px; top: 0; bottom: 0; width: 470px; display: flex; flex-direction: column; justify-content: center; gap: 36px; }
.copy img { height: 64px; align-self: flex-start; }
h1 { margin: 0; font-size: 46px; line-height: 1.12; font-weight: 700; letter-spacing: -0.02em; }
.frame { position: absolute; left: 600px; top: 76px; width: 900px; border-radius: 14px; overflow: hidden;
  box-shadow: 0 0 0 1px ${dark.page.border}, 0 28px 60px rgb(0 0 0 / 0.45); }
.frame img { display: block; width: 900px; }
.beam { position: absolute; left: 0; right: 0; bottom: 0; height: 6px; background: ${dark.chrome.agent}; }
</style></head><body>
<div class="copy"><img src="${STAGE}/logo.svg" alt="Fyrden"><h1>${PITCH}</h1></div>
<div class="frame"><img src="${STAGE}/hero.jpg" alt=""></div>
<div class="beam"></div>
</body></html>`;
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await stage(page, html, {
      "logo.svg": { body: Buffer.from(logoSvg("dark")), type: "image/svg+xml" },
      "hero.jpg": { body: heroFrame, type: "image/jpeg" },
    });
    await page
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((img) => (img as unknown as { decode(): Promise<void> }).decode())),
      );
    return compressPng(await page.screenshot({ animations: "disabled" }));
  } finally {
    await context.close();
  }
}
