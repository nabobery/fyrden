import { useActionData } from "react-router";
import { RefListing } from "../components/ref-listing.js";
import { deleteRef, readRefsPage } from "../lib/ref-pages.server.js";
import type { Route } from "./+types/repo.tags";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Tags · ${params.owner}/${params.repo} · Fyrden` }];
}

export function loader({ request, context, params }: Route.LoaderArgs) {
  return readRefsPage(context, request, params, "tags");
}

export function action({ request, context, params }: Route.ActionArgs) {
  return deleteRef(context, request, params, "tags");
}

export default function Tags({ loaderData }: Route.ComponentProps) {
  const outcome = useActionData<typeof action>();
  return <RefListing kind="tags" page={loaderData} outcome={outcome} />;
}
