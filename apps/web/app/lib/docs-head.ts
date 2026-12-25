import type { MetaDescriptor } from "react-router";
import { DOCS_SOURCE_URL } from "./docs.js";

export interface DocsHeadPage {
  readonly title: string;
  /** The tab's title, which names the site and section around the page's own. */
  readonly documentTitle: string;
  readonly description: string;
  /** The page's own URL at the origin it was asked for, which every deployment has its own of. */
  readonly canonical: string;
  readonly twin: string;
  readonly image: string;
  readonly isIndex: boolean;
}

/** GitHub's social preview size, which docs/assets/social-preview.png is drawn at. */
export const SOCIAL_IMAGE = {
  width: 1280,
  height: 640,
  alt: "Fyrden: the code forge for humans and AI agents, on Cloudflare",
} as const;

const SOURCE_CODE = {
  "@type": "SoftwareSourceCode",
  name: "Fyrden",
  codeRepository: DOCS_SOURCE_URL,
  license: "https://www.apache.org/licenses/LICENSE-2.0",
  programmingLanguage: "TypeScript",
  runtimePlatform: "Cloudflare Workers",
} as const;

/**
 * A docs page's head: its title and description, its canonical URL and Markdown twin, the
 * Open Graph and Twitter cards with the social preview, and what it is in JSON-LD (the
 * project's source code for the index, a technical article about it for each page).
 */
export function docsHead(page: DocsHeadPage): MetaDescriptor[] {
  const { title, description, canonical, image } = page;
  const structured = page.isIndex
    ? {
        "@context": "https://schema.org",
        ...SOURCE_CODE,
        description,
        url: canonical,
        image,
      }
    : {
        "@context": "https://schema.org",
        "@type": "TechArticle",
        headline: title,
        description,
        url: canonical,
        mainEntityOfPage: canonical,
        image,
        inLanguage: "en",
        about: SOURCE_CODE,
      };
  return [
    { title: page.documentTitle },
    { name: "description", content: description },
    { tagName: "link", rel: "canonical", href: canonical },
    { tagName: "link", rel: "alternate", type: "text/markdown", href: page.twin },
    { property: "og:site_name", content: "Fyrden" },
    { property: "og:type", content: page.isIndex ? "website" : "article" },
    { property: "og:title", content: title },
    { property: "og:description", content: description },
    { property: "og:url", content: canonical },
    { property: "og:image", content: image },
    { property: "og:image:width", content: String(SOCIAL_IMAGE.width) },
    { property: "og:image:height", content: String(SOCIAL_IMAGE.height) },
    { property: "og:image:alt", content: SOCIAL_IMAGE.alt },
    { name: "twitter:card", content: "summary_large_image" },
    { name: "twitter:title", content: title },
    { name: "twitter:description", content: description },
    { name: "twitter:image", content: image },
    { name: "twitter:image:alt", content: SOCIAL_IMAGE.alt },
    { "script:ld+json": structured },
  ];
}
