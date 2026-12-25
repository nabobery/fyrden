// A module's test hooks outlive the test that set them: the isolate runs a
// file's tests one after another.
import { beforeEach, onTestFinished } from "vitest";
import { grantHooks } from "../../src/accounts/delegation.js";
import { deletionRunHooks } from "../../src/accounts/deletion-runner.js";
import { emailWriteHooks } from "../../src/accounts/emails.js";
import { orgHooks } from "../../src/accounts/orgs.js";
import { passkeyHooks } from "../../src/auth/login.js";
import { ciScopeHooks } from "../../src/ci/secrets-ops.js";
import { accountHooks } from "../../src/do/OrgDO.js";
import { orgExportHooks } from "../../src/do/org/export-job.js";
import { epochHooks } from "../../src/do/repo/epoch.js";
import { logPageHooks } from "../../src/do/run/log-pages.js";
import { viewerHooks } from "../../src/do/run/viewers.js";
import { feedHooks } from "../../src/do/UserDO.js";
import { sendHooks } from "../../src/email/notifications.js";
import { emailHooks } from "../../src/email/provider.js";
import { lsRefsHooks } from "../../src/git/advertise.js";
import { fetchPlanHooks } from "../../src/git/fetch/plan.js";
import { notificationHooks } from "../../src/notifications/operations.js";
import { authorizeHooks } from "../../src/oauth/authorize.js";
import { exchangeHooks } from "../../src/oauth/exchange.js";
import { issueHooks } from "../../src/oauth/issue.js";
import { barrierHooks } from "../../src/read-model/maintenance.js";
import { handshakeHooks } from "../../src/read-model/restore-token.js";
import { actionsAccessHooks } from "../../src/repos/actions-access.js";
import { actorHooks } from "../../src/repos/actors.js";
import { deletionHooks } from "../../src/repos/deletion.js";
import { publishHooks, visibilityHooks } from "../../src/repos/directory.js";
import { exportHooks } from "../../src/repos/exports.js";
import { dispatchHooks as runDispatchHooks } from "../../src/repos/runs.js";
import { transferHooks } from "../../src/repos/transfer.js";
import { updateHooks } from "../../src/repos/update.js";
import { dispatchHooks as runnerDispatchHooks } from "../../src/runner/dispatch.js";

/** Every object of test hooks a module of `src` exports, by its path under `src`. */
export const MODULE_HOOKS: Readonly<Record<string, Readonly<Record<string, object>>>> = {
  "accounts/delegation.ts": { grantHooks },
  "accounts/deletion-runner.ts": { deletionRunHooks },
  "accounts/emails.ts": { emailWriteHooks },
  "accounts/orgs.ts": { orgHooks },
  "auth/login.ts": { passkeyHooks },
  "ci/secrets-ops.ts": { ciScopeHooks },
  "do/OrgDO.ts": { accountHooks },
  "do/org/export-job.ts": { orgExportHooks },
  "do/UserDO.ts": { feedHooks },
  "do/repo/epoch.ts": { epochHooks },
  "do/run/log-pages.ts": { logPageHooks },
  "do/run/viewers.ts": { viewerHooks },
  "email/notifications.ts": { sendHooks },
  "email/provider.ts": { emailHooks },
  "git/advertise.ts": { lsRefsHooks },
  "git/fetch/plan.ts": { fetchPlanHooks },
  "notifications/operations.ts": { notificationHooks },
  "oauth/authorize.ts": { authorizeHooks },
  "oauth/exchange.ts": { exchangeHooks },
  "oauth/issue.ts": { issueHooks },
  "read-model/maintenance.ts": { barrierHooks },
  "read-model/restore-token.ts": { handshakeHooks },
  "repos/actions-access.ts": { actionsAccessHooks },
  "repos/actors.ts": { actorHooks },
  "repos/deletion.ts": { deletionHooks },
  "repos/directory.ts": { publishHooks, visibilityHooks },
  "repos/exports.ts": { exportHooks },
  "repos/runs.ts": { dispatchHooks: runDispatchHooks },
  "repos/transfer.ts": { transferHooks },
  "repos/update.ts": { updateHooks },
  "runner/dispatch.ts": { dispatchHooks: runnerDispatchHooks },
};

type Hooks = Record<string, unknown>;

const everyHooks = (): [string, Hooks][] =>
  Object.entries(MODULE_HOOKS).flatMap(([module, objects]) =>
    Object.entries(objects).map(([name, hooks]): [string, Hooks] => [
      `${name} (${module})`,
      hooks as Hooks,
    ]),
  );

function restoreModuleHooks(before: ReadonlyMap<Hooks, Hooks>): string[] {
  const changed: string[] = [];
  for (const [label, hooks] of everyHooks()) {
    const kept = before.get(hooks) ?? {};
    for (const key of new Set([...Object.keys(hooks), ...Object.keys(kept)]))
      if (Object.hasOwn(hooks, key) !== Object.hasOwn(kept, key) || hooks[key] !== kept[key])
        changed.push(`${label}.${key}`);
    for (const key of Object.keys(hooks)) delete hooks[key];
    Object.assign(hooks, kept);
  }
  return changed;
}

const moduleHooksNow = (): Map<Hooks, Hooks> =>
  new Map(everyHooks().map(([, hooks]) => [hooks, { ...hooks }]));

// Registered first, so it runs after every `onTestFinished` the test adds: they run in reverse order.
beforeEach(() => {
  const before = moduleHooksNow();
  onTestFinished(() => {
    const changed = restoreModuleHooks(before);
    if (changed.length > 0)
      throw new Error(`the test left module test hooks changed: ${changed.join(", ")}`);
  });
});
