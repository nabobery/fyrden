import { data, Link } from "react-router";
import { pageOfSource, pageUrl } from "../lib/docs.js";
import { docPageAt, docs } from "../lib/docs.server.js";
import type { Route } from "./+types/docs";
import "./docs.css";

export function loader({ params }: Route.LoaderArgs) {
  const page = docPageAt(params["*"] ?? "");
  if (!page) throw data("Not found", { status: 404 });
  return {
    title: page.title,
    html: page.html,
    url: pageUrl(page.page),
    nav: [
      { url: pageUrl(""), label: "Contents" },
      ...docs.nav.map((n) => ({ url: pageUrl(pageOfSource(n.source)), label: n.label })),
    ],
  };
}

export function meta({ loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  if (!loaderData) return [{ title: "Not found · Fyrden" }];
  return [
    {
      title:
        loaderData.url === pageUrl("") ? "Docs · Fyrden" : `${loaderData.title} · Docs · Fyrden`,
    },
  ];
}

export default function DocsPage({ loaderData }: Route.ComponentProps) {
  const { html, url, nav } = loaderData;
  return (
    <main className="docs">
      <nav aria-label="Documentation" className="docs-nav">
        <ul>
          {nav.map((entry) => (
            <li key={entry.url}>
              <Link to={entry.url} aria-current={entry.url === url ? "page" : undefined}>
                {entry.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: docs/site rendered at build time as user Markdown is, raw HTML escaped and unsafe URLs dropped. */}
      <article className="markdown docs-page" dangerouslySetInnerHTML={{ __html: html }} />
    </main>
  );
}
