import { RefListing } from "../components/ref-listing.js";
import { readRefsPage } from "../lib/ref-pages.server.js";
import type { Route } from "./+types/repo.tags";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Tags · ${params.owner}/${params.repo} · Fyrden` }];
}

export function loader({ request, context, params }: Route.LoaderArgs) {
  return readRefsPage(context, request, params, "tags");
}

export default function Tags({ loaderData }: Route.ComponentProps) {
  return <RefListing kind="tags" page={loaderData} />;
}
