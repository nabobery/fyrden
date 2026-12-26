import { BRAND_MARK } from "../../../apps/web/app/lib/brand-mark.js";
import { FJORD } from "../../../apps/web/app/lib/fjord.js";
import { WORDMARK } from "./wordmark.js";

export type LogoBackground = "light" | "dark";

// The header's proportions (apps/web/app/styles/components.css): a 28 px mark, the name at
// 1.1875rem (19 px) after an 8 px gap, centred on the mark.
const MARK_PX = 28;
const NAME_PX = 19;
const GAP_PX = 8;

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * The brand mark and the "Fyrden" wordmark as the site header draws them, for a light or a dark
 * background. The lamp is cut out of the tile and the beam, as the header's lamp shows the bar
 * behind it, so the mark reads on any background.
 */
export function logoSvg(background: LogoBackground): string {
  const ink = background === "light" ? FJORD.light.chrome.mast : FJORD.dark.chrome.mastFg;
  const beam = FJORD[background].chrome.agent;
  const { size, tileRadius, lamp } = BRAND_MARK;
  const scale = (size * (NAME_PX / MARK_PX)) / WORDMARK.unitsPerEm;
  const nameX = size + size * (GAP_PX / MARK_PX);
  const baseline = size / 2 + (WORDMARK.capHeight * scale) / 2;
  const width = Math.ceil(nameX + WORDMARK.advance * scale);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width * 4}" height="${size * 4}" viewBox="0 0 ${width} ${size}" role="img" aria-labelledby="fyrden-logo-title">
  <title id="fyrden-logo-title">Fyrden</title>
  <defs>
    <mask id="fyrden-lamp" maskUnits="userSpaceOnUse" x="0" y="0" width="${size}" height="${size}">
      <rect width="${size}" height="${size}" fill="#fff"/>
      <circle cx="${lamp.cx}" cy="${lamp.cy}" r="${lamp.r}" fill="#000"/>
    </mask>
  </defs>
  <g mask="url(#fyrden-lamp)">
    <rect width="${size}" height="${size}" rx="${tileRadius}" fill="${ink}"/>
    <path d="${BRAND_MARK.beam}" fill="${beam}"/>
  </g>
  <path transform="translate(${round(nameX)} ${round(baseline)}) scale(${round(scale * 1e4) / 1e4})" d="${WORDMARK.d}" fill="${ink}"/>
</svg>
`;
}
