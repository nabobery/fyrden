// The Markdown editor as the server draws it: a plain, labelled textarea
// that works without a script (the Write and Preview tabs come only once
// hydrated, and the preview is the safe browser-side renderer).

import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownEditor } from "../app/components/markdown-editor.js";

describe("the Markdown editor before hydration", () => {
  it("is a labelled textarea with its name, text and requirement, and no tabs", () => {
    const html = renderToString(
      <form>
        <MarkdownEditor
          id="c"
          name="body"
          label="Comment (Markdown)"
          required
          defaultValue="**hi**"
        />
      </form>,
    );
    expect(html).toContain('<label for="c">Comment (Markdown)</label>');
    expect(html).toMatch(
      /<textarea id="c" name="body" class="short" required="">\*\*hi\*\*<\/textarea>/,
    );
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain("Preview");
  });

  it("draws text it is given as text, never as markup", () => {
    const html = renderToString(
      <MarkdownEditor
        name="body"
        label="Comment"
        value="<img src=x onerror=alert(1)>"
        onChange={() => {}}
      />,
    );
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img");
  });
});
