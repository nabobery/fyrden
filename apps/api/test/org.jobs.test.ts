// An account's job queue shares the object's one alarm with its events,
// audit delivery and reconciliation: whoever arms it, the sooner time wins,
// so no user of the alarm moves another's sooner alarm later.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUDIT_RETRY_MS, accountHooks, type OrgDO } from "../src/do/OrgDO.js";
import { user } from "./helpers/api.js";
import { newOrg } from "./helpers/runners.js";

afterEach(() => {
  delete accountHooks.beforeEpochRead;
  vi.useRealTimers();
});

const LABELS = [{ name: "bug", color: "d73a4a", description: null }];

async function account() {
  const owner = await user();
  const org = await newOrg(owner);
  const stub = env.ORG.getByName(org.id) as DurableObjectStub<OrgDO>;
  const at = await runInDurableObject(stub, async (_, state) => {
    await state.storage.deleteAlarm();
    return Date.now();
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  /** Arms the audit delivery's retry, `AUDIT_RETRY_MS` from now. */
  const armAudit = () =>
    runInDurableObject(stub, (instance) => {
      const set = instance.setDefaultLabels(LABELS, {
        accountId: org.id,
        actor: { principalId: owner.principalId },
      });
      expect(set.ok).toBe(true);
    });
  const armJob = (runAt: number) =>
    runInDurableObject(stub, (instance) => {
      instance.jobs.ensure("org_export", uniqueId("job"), { runAt });
    });
  const alarm = () => runInDurableObject(stub, (instance) => instance.nextAlarm());
  return { at, armAudit, armJob, alarm };
}

describe("an account's alarm", () => {
  it("backs off a due export when the restored account cannot read its epoch", async () => {
    const owner = await user();
    const org = await newOrg(owner);
    const stub = env.ORG.getByName(org.id) as DurableObjectStub<OrgDO>;
    const started = await stub.startExport({
      deploymentId: "test-deployment",
      requestedBy: owner.principalId,
    });
    if (!started.ok) throw new Error(started.code);
    await runInDurableObject(stub, (_, state) => state.abort("restore")).catch(() => {});
    const restored = env.ORG.getByName(org.id) as DurableObjectStub<OrgDO>;
    const now = await runInDurableObject(restored, () => Date.now());
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    accountHooks.beforeEpochRead = () => Promise.reject(new Error("directory unavailable"));
    expect(await runDurableObjectAlarm(restored)).toBe(true);
    expect(await restored.exportStatus(started.exportId)).toMatchObject({ phase: "listing" });
    expect(await restored.nextAlarm()).toBe(now + AUDIT_RETRY_MS);
  });

  it("keeps the audit delivery's sooner alarm when a job is due later", async () => {
    const a = await account();
    await a.armAudit();
    expect(await a.alarm()).toBe(a.at + AUDIT_RETRY_MS);
    await a.armJob(a.at + 2 * AUDIT_RETRY_MS);
    expect(await a.alarm()).toBe(a.at + AUDIT_RETRY_MS);
  });

  it("keeps a job's sooner alarm when the audit delivery arms for later", async () => {
    const a = await account();
    await a.armJob(a.at + 1000);
    expect(await a.alarm()).toBe(a.at + 1000);
    await a.armAudit();
    expect(await a.alarm()).toBe(a.at + 1000);
  });

  it("moves a later alarm sooner for a job due first", async () => {
    const a = await account();
    await a.armAudit();
    await a.armJob(a.at + 1000);
    expect(await a.alarm()).toBe(a.at + 1000);
  });
});
