import type { ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import * as icons from "../app/components/icons.js";

const EXPECTED = [
  "AgentIcon",
  "AlertTriangleIcon",
  "BranchIcon",
  "CheckIcon",
  "ChevronDownIcon",
  "ChevronRightIcon",
  "CommandIcon",
  "CopyIcon",
  "FileIcon",
  "FolderIcon",
  "ForkIcon",
  "IssueIcon",
  "LockIcon",
  "MoreIcon",
  "PlusIcon",
  "PullRequestIcon",
  "SearchIcon",
  "SignOutIcon",
  "StarIcon",
  "TagIcon",
];

const exported: [string, ComponentType<icons.IconProps>][] = Object.entries(icons);

const openingTag = (html: string): string => html.slice(0, html.indexOf(">") + 1);

describe("icons", () => {
  it("exports every icon", () => {
    expect(exported.map(([name]) => name)).toEqual(expect.arrayContaining(EXPECTED));
  });

  describe.each(exported)("%s", (_name, Component) => {
    it("is a decorative 16x16 svg drawn in the current colour", () => {
      const html = renderToStaticMarkup(<Component />);
      const svg = openingTag(html);
      expect(svg).toMatch(/^<svg /);
      expect(svg).toContain('viewBox="0 0 16 16"');
      expect(svg).toContain('width="16"');
      expect(svg).toContain('height="16"');
      expect(svg).toContain('aria-hidden="true"');
      expect(svg).toContain('focusable="false"');
      expect(svg).toContain('stroke="currentColor"');
      expect(html).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      for (const [, paint] of html.matchAll(/ (?:fill|stroke)="([^"]*)"/g))
        expect(["none", "currentColor"]).toContain(paint);
      expect(html).toMatch(/<(path|circle|rect|line|polyline|polygon|ellipse)\b/);
    });

    it("takes a size and a class", () => {
      const svg = openingTag(renderToStaticMarkup(<Component size={24} className="lead" />));
      expect(svg).toContain('width="24"');
      expect(svg).toContain('height="24"');
      expect(svg).toContain('class="lead"');
    });
  });
});
