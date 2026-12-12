// The artifact service's blob URLs: HMAC-SHA256 under the CI master key's
// `fyrden-ci-artifact-url:v1` key, covering the path's run and artifact, the
// purpose, the upload id or `d=1`, the expiry, the task and the key id, and
// nothing else. Expiry is checked against the `now` the test passes. And the
// rate-limit key every artifact call spends.
import { describe, expect, it } from "vitest";
import { artifactCallAdmitted, artifactRateKey } from "../src/ci/artifacts/rate-limit.js";
import {
  ARTIFACT_BLOB_PREFIX,
  type ArtifactUrlGrant,
  DOWNLOAD_URL_TTL_S,
  signArtifactUrl,
  verifyArtifactUrl,
} from "../src/ci/artifacts/signed-url.js";
import { ciSigningKeys } from "../src/ci/envelope.js";

const newKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const RUN = "01JDQ7Z8X9Y0ABCDEFGHJKMNPQ";
const OTHER_RUN = "01JDQ7Z8X9Y0ABCDEFGHJKMNPR";
const EXP = 1_900_000_000;
const NOW = (EXP - 60) * 1000;
const ORIGIN = "https://fyrden.test";

const upload: ArtifactUrlGrant = {
  run: RUN,
  id: 3,
  task: 7,
  exp: EXP,
  purpose: "upload",
  uploadId: "AAbbCC-upload_id.0123~xyz",
};
const download: ArtifactUrlGrant = { run: RUN, id: 3, task: 7, exp: EXP, purpose: "download" };

async function ring(vars: Record<string, string>) {
  const keys = await ciSigningKeys(vars);
  if (!keys.current) throw new Error("no current key");
  return { keys, current: keys.current };
}

const signed = async (grant: ArtifactUrlGrant, vars: Record<string, string>) =>
  new URL(`${ORIGIN}${await signArtifactUrl(grant, (await ring(vars)).current)}`);

function withParam(url: URL, name: string, value: string | null): URL {
  const out = new URL(url);
  if (value === null) out.searchParams.delete(name);
  else out.searchParams.set(name, value);
  return out;
}

describe("signed artifact URLs", () => {
  it("verify for their purpose and give back what they grant", async () => {
    const vars = { CI_SECRETS_KEY: newKey() };
    const { keys } = await ring(vars);
    const up = await signed(upload, vars);
    expect(up.pathname).toBe(`${ARTIFACT_BLOB_PREFIX}${RUN}/3`);
    expect(up.searchParams.get("u")).toBe(upload.uploadId);
    expect(up.searchParams.has("d")).toBe(false);
    expect(await verifyArtifactUrl(up, "upload", keys, NOW)).toEqual({ ok: true, grant: upload });
    const down = await signed(download, vars);
    expect(down.searchParams.get("d")).toBe("1");
    expect(down.searchParams.has("u")).toBe(false);
    expect(down.pathname.endsWith(".zip")).toBe(false);
    expect(await verifyArtifactUrl(down, "download", keys, NOW)).toEqual({
      ok: true,
      grant: download,
    });
  });

  it("refuse a change to any field the signature covers", async () => {
    const vars = { CI_SECRETS_KEY: newKey() };
    const { keys } = await ring(vars);
    const up = await signed(upload, vars);
    const changed: [string, URL][] = [
      ["run", new URL(up.toString().replace(RUN, OTHER_RUN))],
      ["artifact", new URL(up.toString().replace(`${RUN}/3`, `${RUN}/4`))],
      ["upload id", withParam(up, "u", `${upload.uploadId}x`)],
      ["expiry", withParam(up, "exp", String(EXP + 3_600))],
      ["task", withParam(up, "t", "8")],
    ];
    for (const [what, url] of changed)
      expect(await verifyArtifactUrl(url, "upload", keys, NOW), what).toEqual({
        ok: false,
        reason: "signature",
      });
    const otherKid = withParam(up, "kid", "0123456789abcdef");
    expect(await verifyArtifactUrl(otherKid, "upload", keys, NOW)).toEqual({
      ok: false,
      reason: "kid",
    });
    // The same URL signed under another master key does not verify under this one.
    const foreign = await signed(upload, { CI_SECRETS_KEY: newKey() });
    expect(await verifyArtifactUrl(foreign, "upload", keys, NOW)).toEqual({
      ok: false,
      reason: "kid",
    });
  });

  it("refuse another task's URL: t is the task that asked for it", async () => {
    const vars = { CI_SECRETS_KEY: newKey() };
    const { keys } = await ring(vars);
    const mine = await signed(download, vars);
    const theirs = await signed({ ...download, task: 8 }, vars);
    expect(mine.searchParams.get("sig")).not.toBe(theirs.searchParams.get("sig"));
    const swapped = withParam(mine, "t", "8");
    expect(await verifyArtifactUrl(swapped, "download", keys, NOW)).toMatchObject({
      ok: false,
      reason: "signature",
    });
  });

  it("refuse a download URL for an upload and an upload URL for a download", async () => {
    const vars = { CI_SECRETS_KEY: newKey() };
    const { keys } = await ring(vars);
    expect(await verifyArtifactUrl(await signed(download, vars), "upload", keys, NOW)).toEqual({
      ok: false,
      reason: "purpose",
    });
    expect(await verifyArtifactUrl(await signed(upload, vars), "download", keys, NOW)).toEqual({
      ok: false,
      reason: "purpose",
    });
    // Turning a download URL into an upload one (or back) breaks the signature.
    const down = await signed(download, vars);
    const asUpload = withParam(withParam(down, "d", null), "u", "x");
    expect(await verifyArtifactUrl(asUpload, "upload", keys, NOW)).toEqual({
      ok: false,
      reason: "signature",
    });
    const up = await signed(upload, vars);
    const asDownload = withParam(withParam(up, "u", null), "d", "1");
    expect(await verifyArtifactUrl(asDownload, "download", keys, NOW)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("leave comp, blockid and any other parameter outside the signature, re-encoded or not", async () => {
    const vars = { CI_SECRETS_KEY: newKey() };
    const { keys } = await ring(vars);
    const up = await signed(upload, vars);
    const block = btoa(`${crypto.randomUUID()}000000000000`);
    const withBlock = new URL(`${up}&comp=block&blockid=${encodeURIComponent(block)}`);
    expect(await verifyArtifactUrl(withBlock, "upload", keys, NOW)).toMatchObject({ ok: true });
    const withList = new URL(`${up}&comp=blocklist&x-extra=1`);
    expect(await verifyArtifactUrl(withList, "upload", keys, NOW)).toMatchObject({ ok: true });
    // A client that encodes every character of the query still sends the same values.
    const encoded = new URL(up);
    encoded.search = [...up.searchParams]
      .map(([k, v]) => `${k}=${[...v].map((ch) => `%${ch.charCodeAt(0).toString(16)}`).join("")}`)
      .join("&");
    expect(await verifyArtifactUrl(encoded, "upload", keys, NOW)).toMatchObject({ ok: true });
  });

  it("expire at exp, exclusive, against the now passed in", async () => {
    const vars = { CI_SECRETS_KEY: newKey() };
    const { keys } = await ring(vars);
    const down = await signed(download, vars);
    expect(await verifyArtifactUrl(down, "download", keys, EXP * 1000 - 1)).toMatchObject({
      ok: true,
    });
    expect(await verifyArtifactUrl(down, "download", keys, EXP * 1000)).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(DOWNLOAD_URL_TTL_S).toBe(3_600);
  });

  for (const grant of [upload, download]) {
    it(`limits the remaining lifetime of each ${grant.purpose} URL`, async () => {
      const vars = { CI_SECRETS_KEY: newKey() };
      const { keys } = await ring(vars);
      const exp = NOW / 1000 + (grant.purpose === "download" ? 3600 : 86400);
      const check = async (deadline: number) =>
        verifyArtifactUrl(
          await signed({ ...grant, exp: deadline }, vars),
          grant.purpose,
          keys,
          NOW,
        );
      expect((await check(exp)).ok).toBe(true);
      expect(await check(exp + 1)).toEqual({ ok: false, reason: "lifetime" });
      const other = await ciSigningKeys({
        CI_SECRETS_KEY: newKey(),
        CI_SECRETS_KEYS_RETIRED: vars.CI_SECRETS_KEY,
      });
      expect(
        (await verifyArtifactUrl(await signed(grant, vars), grant.purpose, other, NOW)).ok,
      ).toBe(false);
    });
  }

  it("accept both active keys during rotation and reject retired keys", async () => {
    const old = newKey();
    const next = newKey();
    const before = await signed(upload, { CI_SECRETS_KEY: old });
    const rotating = await ring({ CI_SECRETS_KEY: old, CI_SECRETS_KEY_NEXT: next });
    expect(await verifyArtifactUrl(before, "upload", rotating.keys, NOW)).toMatchObject({
      ok: true,
    });
    const after = new URL(`${ORIGIN}${await signArtifactUrl(upload, rotating.current)}`);
    expect(after.searchParams.get("kid")).not.toBe(before.searchParams.get("kid"));
    const retired = await ring({ CI_SECRETS_KEY: next, CI_SECRETS_KEYS_RETIRED: old });
    expect(await verifyArtifactUrl(before, "upload", retired.keys, NOW)).toMatchObject({
      ok: false,
      reason: "kid",
    });
    const gone = await ring({ CI_SECRETS_KEY: next });
    expect(await verifyArtifactUrl(before, "upload", gone.keys, NOW)).toEqual({
      ok: false,
      reason: "kid",
    });
    expect(await verifyArtifactUrl(after, "upload", gone.keys, NOW)).toMatchObject({ ok: true });
  });

  it("refuse a signed parameter given twice, both purposes at once, or a malformed path", async () => {
    const vars = { CI_SECRETS_KEY: newKey() };
    const { keys } = await ring(vars);
    const up = await signed(upload, vars);
    for (const name of ["u", "t", "exp", "kid", "sig"]) {
      const twice = new URL(`${up}&${name}=${encodeURIComponent(up.searchParams.get(name) ?? "")}`);
      expect(await verifyArtifactUrl(twice, "upload", keys, NOW), name).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
    const both = new URL(`${up}&d=1`);
    expect(await verifyArtifactUrl(both, "upload", keys, NOW)).toEqual({
      ok: false,
      reason: "malformed",
    });
    for (const path of [`${RUN}/3/x`, `${RUN}/0`, `${RUN}/03`, `not-a-run/3`, `${RUN}`]) {
      const url = new URL(up);
      url.pathname = `${ARTIFACT_BLOB_PREFIX}${path}`;
      expect(await verifyArtifactUrl(url, "upload", keys, NOW), path).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
    expect(await verifyArtifactUrl(withParam(up, "sig", null), "upload", keys, NOW)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});

describe("the artifact rate-limit key", () => {
  it("keeps the same task number of two runs in two buckets", async () => {
    expect(artifactRateKey(RUN, 1)).toBe(`${RUN}:1`);
    expect(artifactRateKey(RUN, 1)).not.toBe(artifactRateKey(OTHER_RUN, 1));
    const keys: string[] = [];
    const limiter = {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: key.startsWith(RUN) };
      },
    } as unknown as RateLimit;
    expect(await artifactCallAdmitted({ RATE_LIMIT_ARTIFACT: limiter }, RUN, 1)).toBe(true);
    expect(await artifactCallAdmitted({ RATE_LIMIT_ARTIFACT: limiter }, OTHER_RUN, 1)).toBe(false);
    expect(keys).toEqual([`${RUN}:1`, `${OTHER_RUN}:1`]);
  });
});
