// A repository's description: given when it is created (by a person, or an agent that may
// only create repositories), held to one rule on create and update, and in the listings
// from the creation's own event.

import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Envelope } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { applyEnvelope } from "../src/queues/events-consumer.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";
import { callTool } from "./helpers/mcp.js";

type Repo = { id: string; name: string; description: string | null };
type Refusal = { code: string; detail: string };

let owner: Who;

beforeAll(async () => {
  owner = await user();
});

const create = (description: unknown, token = owner.token) =>
  json<Repo & Refusal>(
    api("POST", "/user/repos", token, { name: uniqueId("described"), description }),
  );

const read = (name: string) =>
  json<Repo>(api("GET", `/repos/${owner.handle}/${name}`, owner.token));

const ONE_LINE = "at most 350 characters, on one line, with no control characters";

describe("a repository's description when it is created", () => {
  it("is kept without its surrounding spaces, and read back as given", async () => {
    const made = await create("  A widget factory\u00a0 ");
    expect(made).toMatchObject({ status: 201, body: { description: "A widget factory" } });
    expect((await read(made.body.name)).body.description).toBe("A widget factory");
  });

  it("is none for null, an empty string and spaces alone", async () => {
    for (const none of [null, "", "   "]) {
      const made = await create(none);
      expect([none, made.status, made.body.description]).toEqual([none, 201, null]);
    }
  });

  it("counts characters, not UTF-16 units: 350 emoji fit, 351 do not", async () => {
    expect((await create("🧭".repeat(350))).status).toBe(201);
    const long = await create("🧭".repeat(351));
    expect(long).toMatchObject({ status: 422, body: { code: "invalid_input" } });
    expect(long.body.detail).toBe(`description: ${ONE_LINE}`);
  });

  it("refuses line breaks and control characters, creating nothing", async () => {
    for (const text of [
      "two\nlines",
      "tab\there",
      "nul\u0000",
      "esc\u001b[1m",
      "c1\u0085",
      "line\u2028separator",
      "paragraph\u2029separator",
      "trailing line break\n",
      "\tleading tab",
    ]) {
      const name = uniqueId("refused");
      const refused = await json<Refusal>(
        api("POST", "/user/repos", owner.token, { name, description: text }),
      );
      expect([text, refused.status, refused.body.detail]).toEqual([
        text,
        422,
        `description: ${ONE_LINE}`,
      ]);
      expect((await read(name)).status).toBe(404);
    }
  });

  it("replays with the same key and description, and refuses the key for another", async () => {
    const key = crypto.randomUUID();
    const name = uniqueId("keyed");
    const send = (description: string) =>
      createWithKey({ name, description }, key).then(async (res) => ({
        status: res.status,
        replayed: res.headers.get("Idempotent-Replayed"),
        body: await res.json<Repo & Refusal>(),
      }));
    const first = await send("one");
    expect(first).toMatchObject({ status: 201, body: { description: "one" } });
    expect(await send("one")).toEqual({ ...first, replayed: "true" });
    expect(await send("two")).toMatchObject({
      status: 422,
      body: { code: "idempotency_key_reused" },
    });
  });
});

function createWithKey(body: unknown, key: string) {
  return exports.default.fetch(`${ORIGIN}/api/user/repos`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
      "Idempotency-Key": key,
    },
    body: JSON.stringify(body),
  });
}

describe("a repository's description when it is updated", () => {
  it("is held to the same rule as on create", async () => {
    const made = await create(null);
    const path = `/repos/${owner.handle}/${made.body.name}`;
    const update = (description: unknown) =>
      json<Repo & Refusal>(api("PATCH", path, owner.token, { description }));
    expect((await update("  Trimmed  ")).body.description).toBe("Trimmed");
    expect(await update("two\nlines")).toMatchObject({
      status: 422,
      body: { detail: `description: ${ONE_LINE}` },
    });
    expect((await update("Trimmed\n")).status).toBe(422);
    expect((await update("\n")).status).toBe(422);
    expect((await read(made.body.name)).body.description).toBe("Trimmed");
    expect((await update("   ")).body.description).toBeNull();
  });
});

describe("an agent that may only create repositories", () => {
  it("creates one with its description over MCP, though it may not change it later", async () => {
    const overMcp = await agentFor(owner, ["repos:create"], undefined, `${ORIGIN}/mcp`);
    const name = uniqueId("agents");
    const made = await callTool(overMcp.delegated, "create_repo", {
      name,
      description: "Scratch space for a refactor",
    });
    expect(made).toMatchObject({
      isError: false,
      structured: { name, description: "Scratch space for a refactor" },
    });
    expect((await read(name)).body.description).toBe("Scratch space for a refactor");

    const tooLong = await callTool(overMcp.delegated, "create_repo", {
      name: uniqueId("agents"),
      description: "x".repeat(351),
    });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.text).toContain(ONE_LINE);

    const overRest = await agentFor(owner, ["repos:create"]);
    const changed = await json<Refusal>(
      api("PATCH", `/repos/${owner.handle}/${name}`, overRest.delegated, {
        description: "Changed",
      }),
    );
    expect(changed.status).toBe(403);
    expect((await read(name)).body.description).toBe("Scratch space for a refactor");
  });
});

describe("the listings", () => {
  it("have the description from the creation's own event", async () => {
    const made = await create("Listed from the start");
    expect(made.status).toBe(201);
    const sent: Envelope[] = [];
    await runInDurableObject(env.REPO.getByName(made.body.id), async (repo: RepoDO) => {
      repo.sendEvents = async (envelope) => {
        sent.push(envelope);
      };
      await repo.outbox.drain(made.body.id);
    });
    const created = sent.flatMap((e) => e.events).find((e) => e.type === "repo.created");
    expect(created?.entity).toMatchObject({ row: { description: "Listed from the start" } });
    for (const envelope of sent) expect(await applyEnvelope(env, envelope)).toBe("applied");

    const listed = await json<{ repos: Repo[] }>(
      api("GET", "/user/repos?per_page=100", owner.token),
    );
    expect(listed.body.repos.find((r) => r.id === made.body.id)?.description).toBe(
      "Listed from the start",
    );
  });
});
