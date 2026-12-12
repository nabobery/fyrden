// A CI task's runtime token: an HS256 JWT the artifact actions carry, signed
// under a key HKDF derives from the CI master key for `fyrden-ci-runtime:v1`,
// its `kid` naming that master key. Verification checks the algorithm, the
// signature under an active key, `nbf` and `exp` against the given
// time, and the claims' shape.
import { tokenLength } from "@fyrden/domain";
import { describe, expect, it } from "vitest";
import {
  MAX_RUNTIME_TOKEN_BYTES,
  type RuntimeTokenClaims,
  runtimeToken,
  verifyRuntimeToken,
} from "../src/ci/artifacts/runtime-token.js";
import { ciSigningKeys } from "../src/ci/envelope.js";
import { toBase64Url } from "../src/crypto/bytes.js";
import { jobTokenCap, tokenReserve } from "../src/do/run/logs.js";

const encoder = new TextEncoder();
const newKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

const RUN = "01JDQ7Z8X9Y0ABCDEFGHJKMNPQ";
const T = 1_900_000_000;
const claims: RuntimeTokenClaims = {
  run: RUN,
  attempt: 2,
  task: 7,
  jobId: 3,
  iat: T,
  exp: T + 600,
};

async function keysOf(vars: Record<string, string>) {
  const keys = await ciSigningKeys(vars);
  if (!keys.current) throw new Error("no current key");
  return { keys, current: keys.current };
}

async function testSigner(master: string, purpose = "fyrden-ci-runtime:v1") {
  const raw = Uint8Array.from(atob(master), (c) => c.charCodeAt(0));
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(purpose) },
    base,
    { name: "HMAC", hash: "SHA-512", length: 256 },
    false,
    ["sign"],
  );
  const key256 = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(purpose) },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  const segment = (value: unknown) => toBase64Url(encoder.encode(JSON.stringify(value)));
  return async (header: unknown, payload: unknown, options: { hs512?: boolean } = {}) => {
    const input = `${segment(header)}.${segment(payload)}`;
    const signature = await crypto.subtle.sign(
      "HMAC",
      options.hs512 ? key : key256,
      encoder.encode(input),
    );
    return `${input}.${toBase64Url(new Uint8Array(signature))}`;
  };
}

const payloadOf = (c: RuntimeTokenClaims, scp = `Actions.Results:${c.run}:${c.jobId}`) => ({
  iat: c.iat,
  nbf: c.iat,
  exp: c.exp,
  scp,
  run: c.run,
  attempt: c.attempt,
  task: c.task,
  JobID: c.jobId,
});

const decode = (segment: string) =>
  JSON.parse(atob(segment.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;

describe("the runtime token", () => {
  it("round-trips its claims, with the key's id in an HS256 header and the scope the client reads", async () => {
    const master = newKey();
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: master });
    const token = await runtimeToken(claims, current);
    const [header = "", payload = ""] = token.split(".");
    expect(decode(header)).toEqual({ alg: "HS256", typ: "JWT", kid: current.id });
    expect(decode(payload)).toEqual(payloadOf(claims));
    expect(await verifyRuntimeToken(token, keys, T * 1000)).toEqual({ ok: true, claims });
    // The same claims and key give the same bytes, so every offer of a task carries one token.
    expect(await runtimeToken(claims, current)).toBe(token);
  });

  it("is signed with the key HKDF derives for fyrden-ci-runtime:v1, and no other purpose", async () => {
    const master = newKey();
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: master });
    const header = { alg: "HS256", typ: "JWT", kid: current.id };
    const sign = await testSigner(master);
    const token = await sign(header, payloadOf(claims));
    expect(await runtimeToken(claims, current)).toBe(token);
    const other = await (await testSigner(master, "fyrden-ci-artifact-url:v1"))(
      header,
      payloadOf(claims),
    );
    expect(await verifyRuntimeToken(other, keys, T * 1000)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("refuses alg none, HS512 and an algorithm in another case, each correctly formed", async () => {
    const master = newKey();
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: master });
    const sign = await testSigner(master);
    const payload = payloadOf(claims);
    const valid = await sign({ alg: "HS256", typ: "JWT", kid: current.id }, payload);
    const p = valid.split(".")[1] ?? "";
    const none = `${toBase64Url(encoder.encode(JSON.stringify({ alg: "none", typ: "JWT", kid: current.id })))}.${p}.`;
    expect(await verifyRuntimeToken(none, keys, T * 1000)).toEqual({ ok: false, reason: "alg" });
    const hs512 = await sign({ alg: "HS512", typ: "JWT", kid: current.id }, payload, {
      hs512: true,
    });
    expect(await verifyRuntimeToken(hs512, keys, T * 1000)).toEqual({ ok: false, reason: "alg" });
    const lower = await sign({ alg: "hs256", typ: "JWT", kid: current.id }, payload);
    expect(await verifyRuntimeToken(lower, keys, T * 1000)).toEqual({ ok: false, reason: "alg" });
  });

  it("refuses a kid not in the keyring, and a token under another key bearing the keyring's kid", async () => {
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: newKey() });
    const stranger = await keysOf({ CI_SECRETS_KEY: newKey() });
    const foreign = await runtimeToken(claims, stranger.current);
    expect(await verifyRuntimeToken(foreign, keys, T * 1000)).toEqual({
      ok: false,
      reason: "kid",
    });
    const sign = await testSigner(newKey());
    const forged = await sign({ alg: "HS256", typ: "JWT", kid: current.id }, payloadOf(claims));
    expect(await verifyRuntimeToken(forged, keys, T * 1000)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("accepts both active keys through rotation and excludes unwrap-only keys", async () => {
    const old = newKey();
    const next = newKey();
    const before = await keysOf({ CI_SECRETS_KEY: old });
    const token = await runtimeToken(claims, before.current);
    const overlap = { CI_SECRETS_KEY: old, CI_SECRETS_KEY_NEXT: next };
    const staged = await keysOf({ ...overlap, CI_SECRETS_SIGN_WITH_CURRENT: "1" });
    expect(staged.current.id).toBe(before.current.id);
    const padded = await keysOf({ ...overlap, CI_SECRETS_SIGN_WITH_CURRENT: "1\n" });
    expect(padded.current.id).toBe(before.current.id);
    const rotating = await keysOf(overlap);
    const fresh = await runtimeToken(claims, rotating.current);
    expect(fresh).not.toBe(token);
    expect((await verifyRuntimeToken(fresh, staged.keys, T * 1000)).ok).toBe(true);
    for (const value of [fresh, token])
      expect(await verifyRuntimeToken(value, rotating.keys, T * 1000)).toEqual({
        ok: true,
        claims,
      });
    const retired = await ciSigningKeys({ CI_SECRETS_KEY: next, CI_SECRETS_KEYS_RETIRED: old });
    expect(await verifyRuntimeToken(token, retired, T * 1000)).toEqual({
      ok: false,
      reason: "kid",
    });
    expect(await verifyRuntimeToken(fresh, retired, T * 1000)).toEqual({ ok: true, claims });
  });

  it("identifies the misconfigured key even when staging", async () => {
    for (const name of ["CI_SECRETS_KEY", "CI_SECRETS_KEY_NEXT"]) {
      const vars = { CI_SECRETS_KEY: newKey(), CI_SECRETS_KEY_NEXT: newKey(), [name]: "" };
      const staged = await ciSigningKeys({ ...vars, CI_SECRETS_SIGN_WITH_CURRENT: "1" });
      expect(staged.current).toBeUndefined();
      expect(staged.misconfigured).toContain(`${name} is`);
      const invalid = await ciSigningKeys({ ...vars, CI_SECRETS_SIGN_WITH_CURRENT: "bad" });
      expect(invalid.misconfigured).toContain(`${name} is`);
      expect(invalid.misconfigured).toContain("CI_SECRETS_SIGN_WITH_CURRENT");
    }
  });

  it("withholds signatures for a malformed staging setting but still verifies active credentials", async () => {
    const key = newKey();
    const before = await keysOf({ CI_SECRETS_KEY: key });
    const token = await runtimeToken(claims, before.current);
    for (const flag of ["", "0", true]) {
      const ring = await ciSigningKeys({
        CI_SECRETS_KEY: key,
        CI_SECRETS_KEY_NEXT: newKey(),
        CI_SECRETS_SIGN_WITH_CURRENT: flag,
      });
      expect(ring.current).toBeUndefined();
      expect((await verifyRuntimeToken(token, ring, T * 1000)).ok).toBe(true);
    }
  });

  it("limits the entire signed lifetime to 24 hours", async () => {
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: newKey() });
    const exp = T + 86_400;
    const atLimit = await runtimeToken({ ...claims, exp }, current);
    expect((await verifyRuntimeToken(atLimit, keys, T * 1000)).ok).toBe(true);
    const over = await runtimeToken({ ...claims, exp: exp + 1 }, current);
    for (const now of [T, T + 10])
      expect((await verifyRuntimeToken(over, keys, now * 1000)).ok).toBe(false);
  });

  it("refuses a tampered payload, header or signature", async () => {
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: newKey() });
    const token = await runtimeToken(claims, current);
    const [h = "", p = "", s = ""] = token.split(".");
    const otherTask = toBase64Url(encoder.encode(JSON.stringify({ ...decode(p), task: 8 })));
    expect(await verifyRuntimeToken(`${h}.${otherTask}.${s}`, keys, T * 1000)).toEqual({
      ok: false,
      reason: "signature",
    });
    const otherRun = toBase64Url(
      encoder.encode(JSON.stringify({ ...decode(p), run: "01JDQ7Z8X9Y0ABCDEFGHJKMNPR", scp: "x" })),
    );
    expect(await verifyRuntimeToken(`${h}.${otherRun}.${s}`, keys, T * 1000)).toEqual({
      ok: false,
      reason: "signature",
    });
    const typ = toBase64Url(encoder.encode(JSON.stringify({ ...decode(h), typ: "jwt" })));
    expect(await verifyRuntimeToken(`${typ}.${p}.${s}`, keys, T * 1000)).toEqual({
      ok: false,
      reason: "signature",
    });
    const flipped = `${s.slice(0, 10)}${s[10] === "A" ? "B" : "A"}${s.slice(11)}`;
    expect(await verifyRuntimeToken(`${h}.${p}.${flipped}`, keys, T * 1000)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("refuses what is not three base64url segments of JSON objects", async () => {
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: newKey() });
    const token = await runtimeToken(claims, current);
    for (const bad of [
      "",
      "a.b",
      `${token}.x`,
      `${token}=`,
      token.replace(".", ".+"),
      `${toBase64Url(encoder.encode("[1]"))}.${token.split(".")[1]}.${token.split(".")[2]}`,
      `${toBase64Url(encoder.encode("not json"))}.${token.split(".")[1]}.${token.split(".")[2]}`,
    ])
      expect(await verifyRuntimeToken(bad, keys, T * 1000)).toEqual({
        ok: false,
        reason: "malformed",
      });
  });

  it("is valid from nbf, inclusive, until exp, exclusive, against the time it is given", async () => {
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: newKey() });
    const token = await runtimeToken(claims, current);
    expect(await verifyRuntimeToken(token, keys, T * 1000 - 1)).toEqual({
      ok: false,
      reason: "not_yet_valid",
    });
    expect(await verifyRuntimeToken(token, keys, T * 1000)).toMatchObject({ ok: true });
    expect(await verifyRuntimeToken(token, keys, (T + 600) * 1000 - 1)).toMatchObject({
      ok: true,
    });
    expect(await verifyRuntimeToken(token, keys, (T + 600) * 1000)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("refuses a scope with an extra colon, a second scope, or one naming another run or job, each correctly signed", async () => {
    const master = newKey();
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: master });
    const sign = await testSigner(master);
    const header = { alg: "HS256", typ: "JWT", kid: current.id };
    const scope = `Actions.Results:${RUN}:3`;
    expect(await verifyRuntimeToken(await sign(header, payloadOf(claims)), keys, T * 1000)).toEqual(
      { ok: true, claims },
    );
    for (const scp of [
      `${scope}:4`,
      `Actions.Results:${RUN}::3`,
      `${scope} Actions.Results:${RUN}:4`,
      `${scope} `,
      `Actions.Results:01JDQ7Z8X9Y0ABCDEFGHJKMNPR:3`,
      `Actions.Results:${RUN}:4`,
      `Actions.Results:${RUN}:03`,
      `actions.results:${RUN}:3`,
    ])
      expect(
        await verifyRuntimeToken(await sign(header, payloadOf(claims, scp)), keys, T * 1000),
      ).toEqual({ ok: false, reason: "claims" });
    // A run id holding a colon cannot make a well-formed scope.
    const colonRun = { ...claims, run: `${RUN}:4` };
    expect(
      await verifyRuntimeToken(await sign(header, payloadOf(colonRun)), keys, T * 1000),
    ).toEqual({ ok: false, reason: "claims" });
    await expect(runtimeToken(colonRun, current)).rejects.toThrow();
  });

  it("refuses claims of the wrong types or a nbf other than iat, each correctly signed", async () => {
    const master = newKey();
    const { keys, current } = await keysOf({ CI_SECRETS_KEY: master });
    const sign = await testSigner(master);
    const header = { alg: "HS256", typ: "JWT", kid: current.id };
    const base = payloadOf(claims);
    for (const changed of [
      { task: "7" },
      { attempt: 0 },
      { JobID: 1.5 },
      { exp: undefined },
      { nbf: T + 1 },
      { iat: T + 600, nbf: T + 600 },
    ])
      expect(
        await verifyRuntimeToken(await sign(header, { ...base, ...changed }), keys, T * 1000 + 1),
      ).toEqual({ ok: false, reason: "claims" });
  });

  it(`at its claims' maxima is at most ${MAX_RUNTIME_TOKEN_BYTES} bytes`, async () => {
    const { current } = await keysOf({ CI_SECRETS_KEY: newKey() });
    const max = Number.MAX_SAFE_INTEGER;
    const token = await runtimeToken(
      {
        run: "7ZZZZZZZZZZZZZZZZZZZZZZZZZ",
        attempt: max,
        task: max,
        jobId: max,
        iat: max - 1,
        exp: max,
      },
      current,
    );
    expect(encoder.encode(token).length).toBeLessThanOrEqual(MAX_RUNTIME_TOKEN_BYTES);
  });
});

describe("a task's job_token mask rows", () => {
  it("number 9 for a task recorded with a runtime token, 8 for one recorded before", () => {
    expect(jobTokenCap(1)).toBe(9);
    expect(jobTokenCap(null)).toBe(8);
  });

  it("keep room in the add-mask caps for one more token of at most 512 bytes only with a runtime token", () => {
    const before = tokenReserve(null);
    expect(before.values).toBe(8);
    expect(before.bytes).toBe(8 * tokenLength("job"));
    expect(tokenReserve(1)).toEqual({
      values: 9,
      bytes: before.bytes + MAX_RUNTIME_TOKEN_BYTES,
    });
  });
});
