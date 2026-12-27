import { Link } from "react-router";
import { SavedNotice } from "../components/ci-settings-ui.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { SettingsSection, SettingsShell } from "../components/settings-shell.js";
import { StatusBadge } from "../components/status-badge.js";
import { apiGet, withSecondary } from "../lib/api.server.js";
import {
  appliesToText,
  BYPASS_TEXT,
  bypassRole,
  ENFORCEMENT_TONE,
  RULE_TEXT,
  type Ruleset,
  rulesetsPath,
  rulesPagePath,
} from "../lib/rulesets.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.settings.rules";
import "./repo.settings.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Rulesets · ${params.owner}/${params.repo} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const [repo, listed] = await withSecondary(
    apiGet<Repo>(
      context,
      request,
      `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`,
    ),
    apiGet<{ rulesets: Ruleset[] }>(context, request, rulesetsPath(params.owner, params.repo)),
  );
  return { repo, rulesets: listed.rulesets };
}

export default function Rulesets({ loaderData }: Route.ComponentProps) {
  const { repo, rulesets } = loaderData;
  const admin = repo.permissions?.admin === true;
  return (
    <SettingsShell scope={{ kind: "repository", repo }} active="rulesets">
      <SettingsSection
        id="rulesets"
        title="Rulesets"
        actions={
          admin && (
            <Link className="button primary" to={rulesPagePath(repo.owner, repo.name, "new")}>
              New ruleset
            </Link>
          )
        }
      >
        <p className="muted">
          Rules on the branches and tags whose names match: who may push, what a merge needs.
          {!admin && " Only the repository's administrators change them."}
        </p>
        <SavedNotice noun="ruleset" />
        {rulesets.length === 0 ? (
          <p className="muted">No rulesets.</p>
        ) : (
          <RuledList label="Rulesets">
            {rulesets.map((r) => {
              const bypass = bypassRole(r);
              return (
                <RuledRow
                  key={r.id}
                  meta={
                    <StatusBadge tone={ENFORCEMENT_TONE[r.enforcement]}>
                      {r.enforcement}
                    </StatusBadge>
                  }
                >
                  <Link
                    className="settings-row-name"
                    to={rulesPagePath(repo.owner, repo.name, r.id)}
                  >
                    {r.name}
                  </Link>
                  <span className="settings-row-facts">
                    <span className="ruleset-patterns">
                      {r.target === "tag" ? "Tags:" : "Branches:"}
                      {r.conditions.ref_name.include.map((p) => (
                        <code key={p}>{p}</code>
                      ))}
                    </span>
                    <span>{r.rules.map((rule) => RULE_TEXT[rule.type].label).join(", ")}</span>
                    <span>{`Applies to ${appliesToText(r.actor_types)}`}</span>
                    <span>{`Bypass: ${bypass ? BYPASS_TEXT[bypass] : "no one"}`}</span>
                  </span>
                </RuledRow>
              );
            })}
          </RuledList>
        )}
      </SettingsSection>
    </SettingsShell>
  );
}
