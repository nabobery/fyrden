import { Link, redirect } from "react-router";
import { ConnectAgentGuide } from "../components/connect-agent-sheet.js";
import { AccountSettings } from "../components/settings-shell.js";
import { signedInUser, signInUrl } from "../lib/api.server.js";
import type { Route } from "./+types/settings.agents.connect";
import "./settings.css";

export function meta(): Route.MetaDescriptors {
  return [{ title: "Connect an agent · Fyrden" }];
}

const REPOSITORY_NAME = /^[^/\s]+\/[^/\s]+$/;

export async function loader({ request, context }: Route.LoaderArgs) {
  if (!(await signedInUser(context, request))) throw redirect(signInUrl(request));
  const url = new URL(request.url);
  const asked = url.searchParams.get("repository")?.trim() ?? "";
  return { origin: url.origin, repository: REPOSITORY_NAME.test(asked) ? asked : null };
}

export default function ConnectAgent({ loaderData }: Route.ComponentProps) {
  return (
    <AccountSettings active="agents">
      <p className="settings-back">
        <Link to="/settings/agents">Agents</Link>
      </p>
      <h1>Connect an agent</h1>
      <p className="settings-lead">
        Point any MCP client at this instance. It works with the repositories, pull requests and
        issues its token may reach, and nothing else.
      </p>
      <ConnectAgentGuide origin={loaderData.origin} repository={loaderData.repository} />
    </AccountSettings>
  );
}
