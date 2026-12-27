import { data, Outlet } from "react-router";
import { apiGet } from "../lib/api.server.js";
import { repoApiPath } from "../lib/pulls.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.layout";

export { revalidateTab as shouldRevalidate } from "../lib/tab-revalidation.js";

export async function loader({ request, context, params }: Route.LoaderArgs) {
  if (!params.owner || !params.repo) throw data("Not found", { status: 404 });
  const { owner, name, visibility } = await apiGet<Repo>(
    context,
    request,
    repoApiPath(params.owner, params.repo),
  );
  return { owner, name, visibility };
}

export default function RepositoryLayout({ loaderData }: Route.ComponentProps) {
  return <Outlet context={loaderData} />;
}
