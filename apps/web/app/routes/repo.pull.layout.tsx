import { data, Outlet } from "react-router";
import { apiGet } from "../lib/api.server.js";
import { type PullRequest, pullApiPath, pullNumber } from "../lib/pulls.js";
import type { Route } from "./+types/repo.pull.layout";

export { revalidateTab as shouldRevalidate } from "../lib/tab-revalidation.js";

export async function loader({ request, context, params }: Route.LoaderArgs) {
  if (!params.owner || !params.repo) throw data("Not found", { status: 404 });
  return apiGet<PullRequest>(
    context,
    request,
    pullApiPath(params.owner, params.repo, pullNumber(params.number)),
  );
}

export default function PullLayout({ loaderData }: Route.ComponentProps) {
  return <Outlet context={loaderData} />;
}
