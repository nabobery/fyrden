/** The brand mark's geometry in its 40 × 40 box: the header draws it, and so do the README's logos. */
export const BRAND_MARK = {
  size: 40,
  tileRadius: 10,
  beam: "M16 25 36 9v16Z",
  lamp: { cx: 14, cy: 25, r: 5.5 },
} as const;
