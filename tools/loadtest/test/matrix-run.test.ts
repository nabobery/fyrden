import { describe, expect, it } from "vitest";
import { MatrixRun } from "../git/lib/matrix-run.ts";

function matrixRun(keep: boolean, answer: () => Promise<void> = async () => {}) {
  const cancelled: string[] = [];
  const beforeCleanup: (() => Promise<unknown>)[] = [];
  const run = new MatrixRun({
    cancel: (id) => {
      cancelled.push(id);
      return answer();
    },
    beforeCleanup: (work) => beforeCleanup.push(work),
    keep,
  });
  return { run, cancelled, beforeCleanup };
}

describe("MatrixRun", () => {
  it("registers cancelling the run as soon as its id is learned, once", async () => {
    const { run, cancelled, beforeCleanup } = matrixRun(false);
    expect(beforeCleanup).toHaveLength(0);
    run.learn("7");
    expect(beforeCleanup).toHaveLength(1);
    expect(cancelled).toEqual([]);
    run.learn("8");
    expect(run.id).toBe("7");
    expect(beforeCleanup).toHaveLength(1);
    await beforeCleanup[0]?.();
    expect(cancelled).toEqual(["7"]);
  });

  it("cancels once, however often asked", async () => {
    const { run, cancelled, beforeCleanup } = matrixRun(false);
    run.learn("7");
    await expect(run.cancelled()).resolves.toBeUndefined();
    await beforeCleanup[0]?.();
    expect(cancelled).toEqual(["7"]);
  });

  it("fails the work before cleaning up when the cancel fails", async () => {
    const { run, beforeCleanup } = matrixRun(false, async () => {
      throw new Error("cancelling the run: HTTP 500");
    });
    run.learn("7");
    await expect(beforeCleanup[0]?.()).rejects.toThrow("cancelling the run: HTTP 500");
    await expect(run.cancelled()).resolves.toBe("cancelling the run: HTTP 500");
  });

  it("neither registers nor cancels a kept run, or one never learned", async () => {
    const kept = matrixRun(true);
    kept.run.learn("7");
    expect(kept.beforeCleanup).toHaveLength(0);
    await expect(kept.run.cancelled()).resolves.toBeUndefined();
    expect(kept.cancelled).toEqual([]);
    const unknown = matrixRun(false);
    await expect(unknown.run.cancelled()).resolves.toBeUndefined();
    expect(unknown.cancelled).toEqual([]);
  });
});
