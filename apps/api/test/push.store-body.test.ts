// How a push body of unknown length (gzip, or no Content-Length) is stored:
// one PUT up to a part's size, else a multipart upload of equal parts, with
// about one part in memory at a time, and nothing left behind on a failure.
import { env } from "cloudflare:workers";
import { gzipSync } from "node:zlib";
import { createMetrics } from "@fyrden/adapters-cloudflare/obs";
import { createFakeDataset } from "@fyrden/adapters-cloudflare/obs/testing";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it, vi } from "vitest";
import { MIN_PART_BYTES } from "../src/git/chunked/tuning.js";
import { type HeldBody, PushBodyMemory } from "../src/git/push/body-memory.js";
import { storePushBody } from "../src/git/push/store-body.js";
import { PUSH_BODY_IDLE_MS, PUSH_BODY_MEMORY_BYTES } from "../src/git/push/tuning.js";

const PART = MIN_PART_BYTES;
const BLOCK = 64 * 1024;

function noise(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  for (let at = 0; at < length; at += 65_536)
    crypto.getRandomValues(out.subarray(at, Math.min(at + 65_536, length)));
  return out;
}

/** `body` in chunks of `size` bytes, each read when asked for; then closed, or failed with `error`. */
function stream(body: Uint8Array, size: number, error?: Error): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at < body.length) {
        controller.enqueue(body.slice(at, at + size));
        at += size;
      } else if (error) controller.error(error);
      else controller.close();
    },
  });
}

/**
 * The git bucket, logging what is stored and how many bytes are counted as
 * held when each store starts; `fail` refuses that operation unread.
 */
function watchedBucket(memory: PushBodyMemory, { fail, during }: Stored) {
  const events: string[] = [];
  const held: number[] = [];
  const step = (event: string) => {
    events.push(event);
    held.push(memory.heldBytes);
    if (event === during?.event) during.run();
    if (event === fail) throw new Error(`R2 is down at ${event}`);
  };
  const created: { id?: string } = {};
  const watchUpload = (upload: R2MultipartUpload) =>
    new Proxy(upload, {
      get(target, property) {
        if (property === "uploadPart")
          return async (n: number, value: ReadableStream) => {
            step(`part ${n}`);
            return target.uploadPart(n, value);
          };
        if (property === "complete")
          return async (parts: R2UploadedPart[]) => {
            step("complete");
            return target.complete(parts);
          };
        if (property === "abort")
          return async () => {
            step("abort");
            return target.abort();
          };
        return Reflect.get(target, property);
      },
    });
  const bucket = new Proxy(env.GIT, {
    get(target, property) {
      if (property === "put")
        return async (key: string, value: ReadableStream) => {
          step("put");
          return target.put(key, value);
        };
      if (property === "createMultipartUpload")
        return async (key: string) => {
          step("create");
          const upload = await target.createMultipartUpload(key);
          created.id = upload.uploadId;
          return watchUpload(upload);
        };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { bucket, events, held, created };
}

interface Stored {
  fail?: string;
  during?: { event: string; run: () => void };
  gzip?: boolean;
  maxBytes?: number;
  memory?: PushBodyMemory;
  record?: (multipartId: string) => Promise<boolean>;
}

async function store(body: ReadableStream<Uint8Array>, options: Stored = {}) {
  const memory = options.memory ?? new PushBodyMemory(PUSH_BODY_MEMORY_BYTES);
  const watched = watchedBucket(memory, options);
  const key = `scratch/${uniqueId("body")}`;
  const recorded: string[] = [];
  const result = storePushBody(
    watched.bucket,
    key,
    new Request("https://fyrden.test/", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit),
    {
      declaredBytes: undefined,
      maxBytes: options.maxBytes ?? 64 * 1024 * 1024,
      gzip: options.gzip ?? false,
      memory,
      recordMultipart:
        options.record ??
        (async (id) => {
          watched.events.push("record");
          recorded.push(id);
          return true;
        }),
    },
    createMetrics(createFakeDataset().dataset),
  );
  const outcome = await result.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  return { ...outcome, ...watched, key, memory, recorded };
}

const sha256 = async (bytes: BufferSource) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].join();

async function expectStored(key: string, body: Uint8Array<ArrayBuffer>) {
  const object = await env.GIT.get(key);
  expect(object?.size).toBe(body.length);
  expect(await sha256(await (object as R2ObjectBody).arrayBuffer())).toBe(await sha256(body));
}

async function expectNothingOpen(run: Awaited<ReturnType<typeof store>>) {
  expect(run.memory.heldBytes).toBe(0);
  expect(await env.GIT.head(run.key)).toBeNull();
  if (run.created.id)
    await expect(
      env.GIT.resumeMultipartUpload(run.key, run.created.id).uploadPart(9, new Uint8Array(8)),
    ).rejects.toThrow(/does not exist/);
}

describe("a push body of unknown length", () => {
  const single = ["put"];
  const parts = (n: number) => [
    "create",
    "record",
    ...Array.from({ length: n }, (_, i) => `part ${i + 1}`),
    "complete",
  ];
  for (const [name, length, events] of [
    ["nothing", 0, single],
    ["less than a part", 70_000, single],
    ["exactly one part", PART, single],
    ["one byte over a part", PART + 1, parts(2)],
    ["an exact multiple", 2 * PART, parts(2)],
    ["more than two parts", 2 * PART + 12_345, parts(3)],
  ] as const)
    for (const gzip of [false, true])
      it(`of ${name} arrives whole${gzip ? ", inflated" : ""}, with about one part held`, async () => {
        const body = noise(length);
        const run = await store(stream(gzip ? gzipSync(body) : body, 70_001), { gzip });
        expect(run.error).toBeUndefined();
        expect(run.value).toEqual({ ok: true, bytes: length });
        expect(run.events).toEqual(events);
        await expectStored(run.key, body);
        // When a store starts: the blocks of a part at most, the body's first one uncounted.
        const uncounted = length > 0 && length < 2 * PART ? BLOCK : 0;
        expect(Math.max(...run.held)).toBe(
          Math.min(Math.ceil(length / BLOCK) * BLOCK, PART) - uncounted,
        );
        expect(run.memory.heldBytes).toBe(0);
      });

  it("is split into parts when one chunk spans several", async () => {
    const body = noise(3 * PART + 7);
    const run = await store(stream(body, body.length));
    expect(run.events).toEqual(parts(4));
    await expectStored(run.key, body);
    expect(run.memory.heldBytes).toBe(0);
  });

  it("is counted by the blocks it fills, however small the pieces it arrives in", async () => {
    const body = noise(3 * BLOCK + 1);
    const run = await store(
      stream(body, 10).pipeThrough(new IdentityTransformStream() as TransformStream),
    );
    expect(run.value).toEqual({ ok: true, bytes: body.length });
    expect(run.held).toEqual([3 * BLOCK]);
    await expectStored(run.key, body);
  });

  it("is stored by a multipart upload recorded before its first part", async () => {
    const run = await store(stream(noise(PART + 1), 65_536));
    expect(run.events.indexOf("record")).toBe(run.events.indexOf("part 1") - 1);
    expect(run.recorded).toEqual([run.created.id]);
  });

  it("stops when the push is no longer open, its multipart upload aborted", async () => {
    const run = await store(stream(noise(PART + 1), 65_536), { record: async () => false });
    expect(run.value).toMatchObject({ ok: false, reason: "not-open" });
    expect(run.events).toEqual(["create", "abort"]);
    await expectNothingOpen(run);
  });

  it("leaves nothing open when recording its multipart upload fails", async () => {
    const run = await store(stream(noise(PART + 1), 65_536), {
      record: async () => {
        throw new Error("the object was reset");
      },
    });
    expect(String(run.error)).toContain("the object was reset");
    await expectNothingOpen(run);
  });

  for (const fail of ["put", "create", "part 1", "part 2", "complete"])
    it(`holds nothing and leaves nothing open after R2 fails at ${fail}`, async () => {
      const body = noise(fail === "put" ? 70_000 : 2 * PART + 1);
      const run = await store(stream(body, 65_536), { fail });
      expect(String(run.error)).toContain(`R2 is down at ${fail}`);
      await expectNothingOpen(run);
    });

  it("fails with the store's own error even when the abort fails too", async () => {
    const memory = new PushBodyMemory(PUSH_BODY_MEMORY_BYTES);
    const run = await store(stream(noise(PART + 1), 65_536, new Error("client gone")), {
      memory,
      fail: "abort",
    });
    expect(String(run.error)).toContain("client gone");
    expect(memory.heldBytes).toBe(0);
  });

  for (const [when, length] of [
    ["before a part is stored", 70_000],
    ["after one is", PART + 70_000],
  ] as const) {
    it(`holds nothing when its stream fails ${when}`, async () => {
      const run = await store(stream(noise(length), 65_536, new Error("client gone")));
      expect(String(run.error)).toContain("client gone");
      await expectNothingOpen(run);
    });

    it(`is refused as bad gzip when it is cut short ${when}`, async () => {
      const gz = gzipSync(noise(length));
      const run = await store(stream(gz.subarray(0, gz.length - 100), 65_536), { gzip: true });
      expect(run.value).toMatchObject({ ok: false, reason: "bad-gzip" });
      await expectNothingOpen(run);
    });

    it(`keeps its start for the answer when it passes the limit ${when}`, async () => {
      const body = noise(length);
      const run = await store(stream(body, 65_536), { maxBytes: length - 1 });
      expect(run.value).toMatchObject({ ok: false, reason: "too-large" });
      const { head } = run.value as { head: Uint8Array };
      expect(head).toEqual(body.subarray(0, BLOCK));
      await expectNothingOpen(run);
    });
  }
});

describe("push bodies past the memory cap", () => {
  it("are refused while another holds the room, and stored once it is done", async () => {
    const memory = new PushBodyMemory(2 * BLOCK);
    const first = noise(3 * BLOCK);
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    let arrived = () => {};
    const reading = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let pulls = 0;
    const firstStored = store(
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (pulls++ === 0) return controller.enqueue(first.slice());
            // Asked for more: the first chunk is held, all but its first block counted.
            arrived();
            await ended;
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      { memory },
    );
    await reading;
    expect(memory.heldBytes).toBe(2 * BLOCK);

    const body = noise(200_000);
    const refused = await store(stream(body, 1_000), { memory });
    expect(refused.value).toMatchObject({ ok: false, reason: "busy" });
    expect((refused.value as { head: Uint8Array }).head).toEqual(body.subarray(0, BLOCK));
    expect(refused.events).toEqual([]);
    const small = await store(stream(body.slice(0, BLOCK), 1_000), { memory });
    expect(small.value).toEqual({ ok: true, bytes: BLOCK });
    expect(memory.heldBytes).toBe(2 * BLOCK);

    end();
    expect((await firstStored).value).toEqual({ ok: true, bytes: first.length });
    expect(memory.heldBytes).toBe(0);
    const third = await store(stream(body.slice(0, BLOCK + 1), 1_000), { memory });
    expect(third.value).toEqual({ ok: true, bytes: BLOCK + 1 });
  });

  it("are refused after a part is stored too, with the start kept and nothing left open", async () => {
    const memory = new PushBodyMemory(PART + 65_536);
    const body = noise(2 * PART);
    const ballast = memory.open();
    const tight = await store(
      new ReadableStream<Uint8Array>(
        {
          pull: (() => {
            let at = 0;
            return (controller: ReadableStreamDefaultController<Uint8Array>) => {
              if (at > PART) ballast.take(PART + 65_536 - memory.heldBytes);
              controller.enqueue(body.slice(at, at + 65_536));
              at += 65_536;
            };
          })(),
        },
        { highWaterMark: 0 },
      ),
      { memory },
    );
    expect(tight.value).toMatchObject({ ok: false, reason: "busy" });
    expect((tight.value as { head: Uint8Array }).head).toEqual(body.subarray(0, BLOCK));
    expect(tight.events).toEqual(["create", "record", "part 1", "abort"]);
    ballast.close();
    await expectNothingOpen(tight);
  });

  it("take the room of one whose invocation died, once it is silent long enough", async () => {
    const clock = { now: 0 };
    const memory = new PushBodyMemory(100_000, () => clock.now);
    memory.open().take(90_000);
    const body = noise(100_000);
    expect((await store(stream(body, 10_000), { memory })).value).toMatchObject({ reason: "busy" });
    clock.now += PUSH_BODY_IDLE_MS;
    expect((await store(stream(body, 10_000), { memory })).value).toEqual({
      ok: true,
      bytes: body.length,
    });
    expect(memory.heldBytes).toBe(0);
  });

  it("never take the room of one that still arrives, however long a block of it takes", async () => {
    const clock = { now: 0 };
    const memory = new PushBodyMemory(BLOCK, () => clock.now);
    const body = noise(BLOCK + 10);
    const others: (string | undefined)[] = [];
    let at = 0;
    const slow = await store(
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (at > BLOCK) {
              clock.now += PUSH_BODY_IDLE_MS - 1;
              const { value } = await store(stream(noise(BLOCK + 1), BLOCK), { memory });
              others.push(value?.ok === false ? value.reason : "stored");
            }
            if (at >= body.length) return controller.close();
            const size = at === 0 ? BLOCK : 1;
            controller.enqueue(body.slice(at, at + size));
            at += size;
          },
        },
        { highWaterMark: 0 },
      ),
      { memory },
    );
    expect(slow.value).toEqual({ ok: true, bytes: body.length });
    expect(others).toEqual(Array.from({ length: 10 }, () => "busy"));
    expect(memory.heldBytes).toBe(0);
  });

  function contended() {
    const clock = { now: 0 };
    const memory = new PushBodyMemory(PART, () => clock.now);
    const open = vi.spyOn(memory, "open");
    const takeBack = () => {
      clock.now += PUSH_BODY_IDLE_MS;
      const other = memory.open();
      expect(other.take(PART)).toBe(true);
      expect(memory.heldBytes).toBe(PART);
      other.close();
      expect(memory.heldBytes).toBe(0);
    };
    const blocksHeld = () => (open.mock.results[0]?.value as HeldBody | undefined)?.blocks.length;
    return { memory, takeBack, blocksHeld };
  }

  for (const [when, length, events] of [
    ["before a part is stored", 3 * BLOCK, []],
    ["after one is", PART + 3 * BLOCK, ["create", "record", "part 1", "abort"]],
  ] as const)
    for (const [then, more] of [
      ["goes on", 1],
      ["ends", 0],
    ] as const)
      it(`drop the blocks of one stalled ${when}, which is refused when it ${then}`, async () => {
        const { memory, takeBack, blocksHeld } = contended();
        const body = noise(length);
        const held: (number | undefined)[] = [];
        let pulls = 0;
        const stalled = await store(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (pulls++ === 0) return controller.enqueue(body.slice());
                if (pulls === 2) {
                  held.push(blocksHeld());
                  takeBack();
                  held.push(blocksHeld());
                  if (more > 0) return controller.enqueue(new Uint8Array(more));
                }
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { memory },
        );
        expect(stalled.value).toMatchObject({ ok: false, reason: "busy" });
        expect((stalled.value as { head: Uint8Array }).head).toEqual(body.subarray(0, BLOCK));
        expect(stalled.events).toEqual(events);
        expect(held).toEqual([3, 0]);
        await expectNothingOpen(stalled);
      });

  it("leave a part being stored whole, its push refused once it is", async () => {
    const { memory, takeBack } = contended();
    const body = noise(PART + 1);
    const run = await store(stream(body, 65_536), {
      memory,
      during: { event: "part 1", run: takeBack },
    });
    expect(run.error).toBeUndefined();
    expect(run.value).toMatchObject({ ok: false, reason: "busy" });
    expect((run.value as { head: Uint8Array }).head).toEqual(body.subarray(0, BLOCK));
    expect(run.events).toEqual(["create", "record", "part 1", "abort"]);
    await expectNothingOpen(run);
  });

  for (const [event, length] of [
    ["put", 3 * BLOCK],
    ["part 2", PART + 3 * BLOCK],
    ["complete", PART + 3 * BLOCK],
  ] as const)
    it(`leave a body that has arrived whole to be stored, at ${event}`, async () => {
      const { memory, takeBack } = contended();
      const body = noise(length);
      const run = await store(stream(body, 65_536), { memory, during: { event, run: takeBack } });
      expect(run.value).toEqual({ ok: true, bytes: length });
      await expectStored(run.key, body);
      expect(memory.heldBytes).toBe(0);
    });
});
