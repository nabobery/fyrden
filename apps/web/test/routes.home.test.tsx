// The home page: a signed-out visitor's landing keeps its points a list.

import { describe, expect, it } from "vitest";
import Index from "../app/routes/_index.js";
import { renderPage } from "./helpers/render.js";

describe("the signed-out landing", () => {
  it("keeps its markerless points a list of three items", () => {
    const html = renderPage(Index, "/", { user: null });
    const list = /<ul role="list" class="landing-points">([\s\S]*?)<\/ul>/.exec(html);
    expect(list?.[1]?.match(/<li>/g)).toHaveLength(3);
  });
});
