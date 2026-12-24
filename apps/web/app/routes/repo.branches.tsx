import { useActionData } from "react-router";
import { RefListing } from "../components/ref-listing.js";
import { deleteRef, readRefsPage } from "../lib/ref-pages.server.js";
import type { Route } from "./+types/repo.branches";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Branches · ${params.owner}/${params.repo} · Fyrden` }];
}

export function loader({ request, context, params }: Route.LoaderArgs) {
  return readRefsPage(context, request, params, "branches");
}

export function action({ request, context, params }: Route.ActionArgs) {
  return deleteRef(context, request, params, "branches");
}

export default function Branches({ loaderData }: Route.ComponentProps) {
  const outcome = useActionData<typeof action>();
  return <RefListing kind="branches" page={loaderData} outcome={outcome} />;
}
