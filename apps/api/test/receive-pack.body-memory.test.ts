// Pushes whose body the Worker buffers (gzip, or no Content-Length), over
// HTTP: past the isolate's memory cap git gets a message to push again; a
// body larger than one part commits; and one that fails leaves no multipart
// upload open.
import { env } from "cloudflare:workers";
import { gzipSync } from "node:zlib";
import { beforeAll, describe, expect, inject, it, onTestFinished } from "vitest";
import { REPO_DELETED } from "../src/do/repo/events.js";
import { MIN_PART_BYTES } from "../src/git/chunked/tuning.js";
import { pushBodyMemory } from "../src/git/push/body-memory.js";
import { PUSH_BODY_MEMORY_BYTES } from "../src/git/push/tuning.js";
import { fromHex } from "./helpers/git-oracle.js";
import { commit, concat, object, packOf } from "./helpers/pack-build.js";
import { type PushTarget, postPush, pushTarget } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { inRepo, signal } from "./helpers/repo-git.js";

const fx = inject("pushFixtures");
const MAIN = "refs/heads/main";
const BLOCK = 64 * 1024;
const gzipped = { "Content-Encoding": "gzip" };
const BUSY = /this server is storing as many pushes as it can hold; push again/;

/** A push of one commit with a file that does not compress, larger than two parts. */
let large: { body: Uint8Array; head: string };

beforeAll(async () => {
  const data = new Uint8Array(2 * MIN_PART_BYTES + 100_000);
  for (let at = 0; at < data.length; at += 65_536)
    crypto.getRandomValues(data.subarray(at, Math.min(at + 65_536, data.length)));
  const blob = await object("blob", data);
  const entry = new TextEncoder().encode("100644 big.bin\0");
  const tree = await object("tree", concat([entry, blob.oid]));
  const head = await commit(tree.oid, [], 1_767_225_600, "big");
  const oid = [...head.oid].map((b) => b.toString(16).padStart(2, "0")).join("");
  const commands = pushBody([{ old: ZERO, new: oid, ref: MAIN }], { pack: "" });
  large = { body: concat([commands, await packOf([head, tree, blob])]), head: oid };
});

const small = (caps?: string[]) =>
  pushBody([{ old: ZERO, new: fx.c2, ref: MAIN }], { pack: fx.packC2, ...(caps && { caps }) });

/** A push whose body does not fit in the one block that is never refused. */
const overOneBlock = (caps?: string[]) => concat([small(caps), new Uint8Array(BLOCK)]);

const text = (reply: { bytes: Uint8Array }) => new TextDecoder().decode(reply.bytes);

const uploadsOf = (target: PushTarget) =>
  inRepo(target.repo.stub, async ({ git }) => ({
    uploads: git.context.storage.sql
      .exec<{ state: string; multipart_id: string | null }>(
        "SELECT state, multipart_id FROM uploads",
      )
      .toArray(),
    scratch: (await env.GIT.list({ prefix: `net/${git.networkId()}/scratch/` })).objects.length,
  }));

/** The git bucket, with each multipart upload's key and id, and `fail` refusing that part. */
function watchedGit(order: string[], fail?: number) {
  const created: { key: string; id: string }[] = [];
  const GIT = new Proxy(env.GIT, {
    get(bucket, property) {
      if (property === "createMultipartUpload")
        return async (key: string) => {
          const upload = await bucket.createMultipartUpload(key);
          created.push({ key, id: upload.uploadId });
          order.push("create");
          return new Proxy(upload, {
            get(target, name) {
              if (name === "uploadPart")
                return async (n: number, value: ReadableStream) => {
                  order.push(`part ${n}`);
                  if (n === fail) throw new Error("R2 is down");
                  return target.uploadPart(n, value);
                };
              const value = Reflect.get(target, name);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        };
      const value = Reflect.get(bucket, property);
      return typeof value === "function" ? value.bind(bucket) : value;
    },
  });
  return { GIT, created };
}

/**
 * The repository binding, noting when the commands were checked and a
 * multipart upload recorded; `deleted`: the repository is gone by then.
 */
function watchedRepo(order: string[], deleted = false): Env["REPO"] {
  return new Proxy(env.REPO, {
    get(namespace, property) {
      if (property !== "getByName") {
        const value = Reflect.get(namespace, property);
        return typeof value === "function" ? value.bind(namespace) : value;
      }
      return (name: string) =>
        new Proxy(namespace.getByName(name), {
          get(stub, method) {
            const value: unknown = Reflect.get(stub, method);
            if (typeof value !== "function") return value;
            return async (...args: unknown[]) => {
              if (deleted && method === "recordPushMultipart") throw new Error(REPO_DELETED);
              const answer: unknown = await Reflect.apply(value, stub, args);
              if (method === "recordPushMultipart") order.push("recorded");
              if (method === "precheckPush") order.push("checked");
              return answer;
            };
          },
        });
    },
  });
}

const expectAborted = async (created: readonly { key: string; id: string }[]) => {
  expect(created).toHaveLength(1);
  for (const { key, id } of created)
    await expect(
      env.GIT.resumeMultipartUpload(key, id).uploadPart(9, new Uint8Array(8)),
    ).rejects.toThrow(/does not exist/);
};

describe("receive-pack past the isolate's push body memory", () => {
  it("tells git to push again, while the push that holds the room completes", async () => {
    const [first, second, third] = [await pushTarget(), await pushTarget(), await pushTarget()];
    const { body } = large;
    const held = signal();
    const resumed = signal();
    let pulls = 0;
    const completing = postPush(
      first,
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (pulls++ === 0) return controller.enqueue(body.slice(0, -8));
            held.open();
            await resumed.wait();
            controller.enqueue(body.slice(-8));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    );
    await held.wait();
    // All but its last bytes were read: two parts are stored, and the blocks of the rest held.
    const rest = large.body.length - 2 * MIN_PART_BYTES;
    expect(pushBodyMemory.heldBytes).toBe(Math.ceil(rest / BLOCK) * BLOCK);
    const others = pushBodyMemory.open();
    onTestFinished(() => others.close());
    expect(others.take(PUSH_BODY_MEMORY_BYTES - pushBodyMemory.heldBytes)).toBe(true);

    const sideband = await postPush(second, gzipSync(overOneBlock()), { headers: gzipped });
    expect(sideband.status).toBe(200);
    expect(sideband.contentType).toBe("application/x-git-receive-pack-result");
    expect(text(sideband).charCodeAt(4)).toBe(3);
    expect(text(sideband)).toMatch(BUSY);
    const plain = await postPush(second, gzipSync(overOneBlock(["report-status"])), {
      headers: gzipped,
    });
    expect(plain.status).toBe(200);
    expect(text(plain)).toMatch(/^[0-9a-f]{4}ERR /);
    expect(text(plain)).toMatch(BUSY);
    expect(await uploadsOf(second)).toEqual({
      uploads: [
        { state: "rejected", multipart_id: null },
        { state: "rejected", multipart_id: null },
      ],
      scratch: 0,
    });
    const fits = await postPush(second, gzipSync(small()), { headers: gzipped });
    expect(fits.report).toContain(`ok ${MAIN}\n`);

    others.close();
    resumed.open();
    expect((await completing).report).toContain(`ok ${MAIN}\n`);
    expect(pushBodyMemory.heldBytes).toBe(0);
    const after = await postPush(third, gzipSync(large.body), { headers: gzipped });
    expect(after.report).toContain(`ok ${MAIN}\n`);
    expect(pushBodyMemory.heldBytes).toBe(0);
  });
});

describe("receive-pack with a buffered body larger than one part", () => {
  for (const gzip of [true, false])
    it(`commits it ${gzip ? "sent as gzip" : "sent without a length"}, recorded before its first part`, async () => {
      const target = await pushTarget();
      const order: string[] = [];
      const { GIT } = watchedGit(order);
      const reply = await postPush(target, gzip ? gzipSync(large.body) : large.body, {
        chunked: !gzip,
        ...(gzip && { headers: gzipped }),
        bindings: { GIT, REPO: watchedRepo(order) },
      });
      expect(reply.report).toContain(`ok ${MAIN}\n`);
      expect(order).toEqual(["create", "recorded", "part 1", "part 2", "part 3"]);
      expect(await uploadsOf(target)).toEqual({
        uploads: [{ state: "committed", multipart_id: null }],
        scratch: 0,
      });
      expect(pushBodyMemory.heldBytes).toBe(0);
    });

  for (const gzip of [true, false])
    it(`commits it through the rulesets' check of its commands (${gzip ? "gzip" : "no length"})`, async () => {
      const target = await pushTarget();
      await inRepo(target.repo.stub, (repo) => {
        repo.rulesetStore.create(
          {
            name: "protected",
            target: "branch",
            enforcement: "active",
            conditions: { ref_name: { include: ["refs/heads/protected"], exclude: [] } },
            rules: [{ type: "update" }],
            bypass_actors: [],
          },
          null,
        );
      });
      const order: string[] = [];
      const { GIT } = watchedGit(order);
      const reply = await postPush(target, gzip ? gzipSync(large.body) : large.body, {
        chunked: !gzip,
        ...(gzip && { headers: gzipped }),
        bindings: { GIT, REPO: watchedRepo(order) },
      });
      expect(reply.report).toContain(`ok ${MAIN}\n`);
      expect(order).toEqual(["checked", "create", "recorded", "part 1", "part 2", "part 3"]);
      expect(pushBodyMemory.heldBytes).toBe(0);
    });

  it("keeps the store alive while its body arrives, should its client go away", async () => {
    const target = await pushTarget();
    const { body } = large;
    const pending = new Set<Promise<unknown>>();
    let keptWhileHeld: Promise<unknown>[] = [];
    let heldAtEnd: number | undefined;
    let pulls = 0;
    const reply = await postPush(
      target,
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (pulls++ === 0) return controller.enqueue(body.slice());
            // The object has answered since: what other work was kept alive has settled.
            await uploadsOf(target);
            keptWhileHeld = [...pending];
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      {
        onWaitUntil: (work) => {
          pending.add(work);
          void work.then(() => {
            pending.delete(work);
            if (keptWhileHeld.includes(work)) heldAtEnd = pushBodyMemory.heldBytes;
          });
        },
      },
    );
    expect(reply.report).toContain(`ok ${MAIN}\n`);
    expect(keptWhileHeld).toHaveLength(1);
    expect(heldAtEnd).toBe(0);
  });

  it("leaves no upload open when R2 fails in the middle", async () => {
    const target = await pushTarget();
    const { GIT, created } = watchedGit([], 2);
    const reply = await postPush(target, large.body, { chunked: true, bindings: { GIT } });
    expect(reply.status).toBe(500);
    await expectAborted(created);
    expect(await uploadsOf(target)).toMatchObject({
      uploads: [{ state: "rejected", multipart_id: null }],
      scratch: 0,
    });
    expect(pushBodyMemory.heldBytes).toBe(0);
  });

  it("leaves no upload open when its client goes away in the middle", async () => {
    const target = await pushTarget();
    const { GIT, created } = watchedGit([]);
    let at = 0;
    const cut = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at > MIN_PART_BYTES + 200_000) return controller.error(new Error("client gone"));
        controller.enqueue(large.body.slice(at, at + 65_536));
        at += 65_536;
      },
    });
    const reply = await postPush(target, cut, { bindings: { GIT } });
    expect(reply.status).toBe(500);
    await expectAborted(created);
    expect(await uploadsOf(target)).toMatchObject({
      uploads: [{ state: "rejected", multipart_id: null }],
      scratch: 0,
    });
    expect(pushBodyMemory.heldBytes).toBe(0);
  });

  it("answers that the repository is gone when it was deleted meanwhile", async () => {
    const target = await pushTarget();
    const { GIT, created } = watchedGit([]);
    const reply = await postPush(target, large.body, {
      chunked: true,
      bindings: { GIT, REPO: watchedRepo([], true) },
    });
    expect(reply.status).toBe(200);
    expect(text(reply)).toContain("repository not found");
    await expectAborted(created);
    expect(pushBodyMemory.heldBytes).toBe(0);
  });

  it("stops when the push was ended meanwhile", async () => {
    const target = await pushTarget();
    const { GIT, created } = watchedGit([]);
    let at = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (at === 0)
            await inRepo(target.repo.stub, ({ git }) => {
              for (const { upload_id } of git.context.storage.sql
                .exec<{ upload_id: string }>("SELECT upload_id FROM uploads")
                .toArray())
                git.uploads.abort(upload_id, "expired");
            });
          controller.enqueue(large.body.slice(at, at + 65_536));
          at += 65_536;
          if (at >= large.body.length) controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const reply = await postPush(target, body, { bindings: { GIT } });
    expect(reply.status).toBe(200);
    expect(text(reply).charCodeAt(4)).toBe(3);
    expect(text(reply)).toContain("this push has expired; push again");
    await expectAborted(created);
    expect(pushBodyMemory.heldBytes).toBe(0);
  });
});

describe("a push's recorded multipart upload", () => {
  it("is aborted with the push when the Worker could not", async () => {
    const target = await pushTarget();
    const { stub } = target.repo;
    const begun = await stub.beginPush({ principal: target.owner.principalId, tokenId: "tok_m" });
    if (!begun.ok) throw new Error(begun.error);
    const upload = await env.GIT.createMultipartUpload(begun.bodyKey);
    expect(await stub.recordPushMultipart(begun.uploadId, upload.uploadId)).toBe(true);
    await upload.uploadPart(1, fromHex("00"));
    await stub.abortPush(begun.uploadId);
    await expectAborted([{ key: begun.bodyKey, id: upload.uploadId }]);
    expect(await uploadsOf(target)).toMatchObject({ uploads: [{ multipart_id: null }] });
    expect(await stub.recordPushMultipart(begun.uploadId, "another")).toBe(false);
    expect(await stub.recordPushMultipart("01ARZ3NDEKTSV4RRFFQ69G5FAV", "another")).toBe(false);
  });
});
