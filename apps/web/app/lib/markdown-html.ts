import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";

/**
 * GitHub-flavored Markdown as HTML that is safe to put in a page: raw HTML
 * in the source is escaped, not passed through, and link and image URLs
 * keep only safe protocols (micromark's defaults; a `javascript:` link
 * loses its URL). Each table is wrapped in a `.table-scroll` box.
 */
export function markdownHtml(source: string): string {
  return micromark(source, {
    extensions: [gfm()],
    htmlExtensions: [gfmHtml()],
    allowDangerousHtml: false,
    allowDangerousProtocol: false,
  })
    .replaceAll("<table>", '<div class="table-scroll"><table>')
    .replaceAll("</table>", "</table></div>");
}
