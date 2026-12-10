import { env } from "cloudflare:workers";
import { createClockBlockCache } from "@fyrden/adapters-cloudflare";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { archiveJobId, RepoArchives } from "../src/do/repo/archive.js";
import { countingBucket, recordingMetrics, throughWorker } from "./helpers/fetch-repo.js";
import { ORIGIN } from "./helpers/git-http.js";
import { scopedToken } from "./helpers/principals.js";
import { type PushTarget, postPush, pushTarget } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";
import { logs } from "./setup/log-capture.js";

const fx = inject("browseFixtures");
let target: PushTarget;
let pat: string;
let path: string;
let keys: readonly string[];
let expected: Uint8Array;
const etag = () => `"${fx.revs.main}.tar.gz"`;

beforeAll(async () => {
  target = await pushTarget();
  pat = await scopedToken(target.owner.principalId, [], "pat");
  const pushed = await postPush(
    target,
    pushBody(
      fx.refs.map((r) => ({ old: ZERO, new: r.oid, ref: r.name })),
      { pack: fx.packHex },
    ),
  );
  expect(pushed.report.filter((line) => line.startsWith("ng"))).toEqual([]);
  const handle = target.owner.principalId.toLowerCase().replace("_", "-");
  path = `/api/repos/${handle}/${target.repo.name}/tarball`;
  const built = await inRepo(target.repo.stub, async ({ git }) => {
    const archives = new RepoArchives({
      git,
      memoryBlocks: createClockBlockCache(),
      policy: { sliceEntries: 1 },
    });
    const input = {
      commit: fx.revs.main as string,
      mtime: 0,
      format: "tar.gz" as const,
      prefix: `${handle}-${target.repo.name}-${(fx.revs.main as string).slice(0, 7)}`,
      budgetMs: 0,
    };
    let status = await archives.request(input);
    const runId = git.context.storage.sql
      .exec<{ run_id: string }>("SELECT run_id FROM archives WHERE prefix = ?", input.prefix)
      .one().run_id;
    for (let steps = 0; status.ok && status.value.state === "building"; steps++) {
      if (steps >= 500) throw new Error("archive did not complete");
      await git.jobs.runJob(archiveJobId(runId), archives.handler(), git.memory, git.context.now());
      status = await archives.request(input);
    }
    if (!status.ok || status.value.state !== "ready") throw new Error("archive is not ready");
    return status.value;
  });
  keys = built.keys;
  expect(keys.length).toBeGreaterThan(2);
  const parts = await Promise.all(
    keys.map(async (key) => {
      const object = await env.GIT.get(key);
      if (!object) throw new Error("missing fixture segment");
      return new Uint8Array(await object.arrayBuffer());
    }),
  );
  expected = new Uint8Array(built.bytes);
  let at = 0;
  for (const part of parts) {
    expected.set(part, at);
    at += part.length;
  }
});

function bucketWith(get: (key: string) => Promise<R2ObjectBody | null>): R2Bucket {
  return new Proxy(env.GIT, {
    get(target, member) {
      if (member === "get") return get;
      const value = Reflect.get(target, member, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function observedPipe(
  object: R2ObjectBody,
  settled: PromiseWithResolvers<"finished" | "failed">,
): R2ObjectBody {
  const body = new Proxy(object.body, {
    get(target, member) {
      if (member === "pipeTo")
        return (writable: WritableStream<Uint8Array>, options?: StreamPipeOptions) => {
          const piping = target.pipeTo(writable, options);
          void piping.then(
            () => settled.resolve("finished"),
            () => settled.resolve("failed"),
          );
          return piping;
        };
      const value = Reflect.get(target, member, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(object, {
    get(target, member) {
      return member === "body" ? body : Reflect.get(target, member, target);
    },
  });
}

function request(headers: Record<string, string> = {}, method = "GET") {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { Authorization: `Bearer ${pat}`, ...headers },
  });
}

describe("archive segment streaming", () => {
  it("pipes every segment in byte order with no whole-body arrayBuffer calls", async () => {
    let copies = 0;
    const metrics = recordingMetrics();
    const reads: string[] = [];
    const bucket = bucketWith(async (key) => {
      reads.push(key);
      const object = await env.GIT.get(key);
      if (!object) return null;
      return new Proxy(object, {
        get(target, member) {
          if (member === "arrayBuffer")
            return () => {
              copies++;
              return target.arrayBuffer();
            };
          const value = Reflect.get(target, member, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    await throughWorker(
      request(),
      { plan: undefined, bucket, metrics: metrics.dataset },
      async (response) => {
        expect(response.status).toBe(200);
        expect(response.headers.get("ETag")).toBe(etag());
        expect(response.headers.get("Content-Length")).toBe(String(expected.length));
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(expected);
      },
    );
    expect(reads).toEqual(keys);
    expect(copies).toBe(0);
    expect(
      metrics.points
        .filter((p) => p.name === "r2.class_b" && p.blobs[1] === "get_archive")
        .reduce((sum, p) => sum + p.value, 0),
    ).toBe(keys.length);
  });

  it("answers HEAD with archive headers and no R2 segment GET", async () => {
    const counted = countingBucket(env.GIT);
    const handle = target.owner.principalId.toLowerCase().replace("_", "-");
    const filename = `${handle}-${target.repo.name}-${(fx.revs.main as string).slice(0, 7)}.tar.gz`;
    await throughWorker(
      request({}, "HEAD"),
      { plan: undefined, bucket: counted.bucket },
      async (response) => {
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Length")).toBe(String(expected.length));
        expect(response.headers.get("ETag")).toBe(etag());
        expect(response.headers.get("Content-Type")).toBe("application/gzip");
        expect(response.headers.get("Content-Disposition")).toBe(
          `attachment; filename="${filename}"`,
        );
        expect(await response.text()).toBe("");
        expect(counted.calls).toEqual([]);
      },
    );
    expect(counted.calls).toEqual([]);
  });

  it("answers 304 before any R2 segment GET", async () => {
    const counted = countingBucket(env.GIT);
    await throughWorker(
      request({ "If-None-Match": etag() }),
      { plan: undefined, bucket: counted.bucket },
      async (response) => {
        expect(response.status).toBe(304);
        expect(await response.text()).toBe("");
      },
    );
    expect(counted.calls).toEqual([]);
  });

  it("cancels an active native R2 pipe without opening later segments", async () => {
    const key = uniqueId("archive-cancel");
    await env.GIT.put(key, new Uint8Array(2 * 1024 * 1024).fill(7));
    const object = await env.GIT.get(key);
    if (!object) throw new Error("missing cancellation fixture");
    const settled = Promise.withResolvers<"finished" | "failed">();
    const reads: string[] = [];
    const bucket = bucketWith(async (key) => {
      reads.push(key);
      return observedPipe(object, settled);
    });
    await throughWorker(request(), { plan: undefined, bucket }, async (response) => {
      const reader = response.body?.getReader();
      const first = await reader?.read();
      expect(first?.value?.length).toBeGreaterThan(0);
      expect(first?.value?.length).toBeLessThan(object.size);
      await reader?.cancel("client disconnected");
      expect(await settled.promise).toBe("failed");
    });
    expect(object.body.locked).toBe(false);
    expect(logs.entries().filter((line) => line.level === "error")).toEqual([]);
    expect(
      logs
        .entries()
        .filter((line) => line.level === "warn" && line.msg === "archive response ended early"),
    ).toEqual([expect.objectContaining({ repoId: target.repo.id, key: keys[0] })]);
    expect(reads).toEqual([keys[0]]);
  });

  it("cancels a native R2 body whose GET completes after the client disconnects", async () => {
    const object = await env.GIT.get(keys[0] as string);
    if (!object) throw new Error("missing fixture segment");
    const settled = Promise.withResolvers<"finished" | "failed">();
    const pending = Promise.withResolvers<R2ObjectBody | null>();
    const reads: string[] = [];
    const bucket = bucketWith(async (key) => {
      reads.push(key);
      return pending.promise;
    });
    await throughWorker(request(), { plan: undefined, bucket }, async (response) => {
      expect(reads).toEqual([keys[0]]);
      await response.body?.cancel("disconnected during GET");
      pending.resolve(observedPipe(object, settled));
      expect(await settled.promise).toBe("failed");
    });
    expect(object.body.locked).toBe(false);
    const reader = object.body.getReader();
    try {
      await expect(reader.read()).rejects.toThrow("disconnected during GET");
    } finally {
      reader.releaseLock();
    }
    expect(logs.entries().filter((line) => line.level === "error")).toEqual([]);
    expect(
      logs
        .entries()
        .filter((line) => line.level === "warn" && line.msg === "archive response ended early"),
    ).toEqual([expect.objectContaining({ repoId: target.repo.id, key: keys[0] })]);
    expect(reads).toEqual([keys[0]]);
  });

  it.each(["missing", "get failure", "body failure"] as const)(
    "fails the response and stops after a segment %s",
    async (failure) => {
      const reads: string[] = [];
      const bucket = bucketWith(async (key) => {
        reads.push(key);
        if (key !== keys[1]) return env.GIT.get(key);
        if (failure === "missing") return null;
        if (failure === "get failure") throw new Error("segment get failed");
        const object = await env.GIT.get(key);
        if (!object) return null;
        await object.body.cancel();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("segment body failed"));
          },
        });
        return new Proxy(object, {
          get(target, member) {
            return member === "body" ? body : Reflect.get(target, member, target);
          },
        });
      });
      await throughWorker(request(), { plan: undefined, bucket }, async (response) => {
        expect(response.status).toBe(200);
        await expect(response.arrayBuffer()).rejects.toThrow();
      });
      expect(reads).toEqual(keys.slice(0, 2));
      expect(logs.entries().filter((line) => line.level === "error")).toEqual(
        failure === "body failure"
          ? []
          : [
              expect.objectContaining({
                msg: "archive segment read failed",
                repoId: target.repo.id,
                key: keys[1],
              }),
            ],
      );
      expect(
        logs
          .entries()
          .filter((line) => line.level === "warn" && line.msg === "archive response ended early"),
      ).toEqual(
        failure === "body failure"
          ? [expect.objectContaining({ repoId: target.repo.id, key: keys[1] })]
          : [],
      );
    },
  );
});
