/*
 * The artifact service's blob URLs. The stock client sends no credential on
 * Put Block, Put Block List or the download's GET (measured), so the URL
 * alone authorizes the call: HMAC-SHA256 under the CI master key's
 * `artifactUrl` key (HKDF, `fyrden-ci-artifact-url:v1`), the master key's id
 * as `kid`. The signature covers the run and artifact of the path, the
 * purpose (an upload id for uploads, `d=1` for the download), the expiry
 * (`exp`, seconds), the task that asked for the URL (`t`) and the `kid`.
 * Every other query parameter, the Azure client's `comp` and `blockid`
 * among them, is outside it. Values are signed decoded, so a client that
 * re-encodes the query still matches.
 */
import { fromBase64Url, toBase64Url } from "../../crypto/bytes.js";
import type { KeyringKey } from "../../crypto/keyring.js";
import type { CiSigningKey, CiSigningKeys } from "../envelope.js";
import { MAX_RUNTIME_TTL_S } from "./runtime-token.js";

export const ARTIFACT_BLOB_PREFIX = "/api/ci/artifact-blobs/";
/** How long a download URL lives (Gitea's 60 minutes). */
export const DOWNLOAD_URL_TTL_S = 60 * 60;

export type ArtifactUrlPurpose = "upload" | "download";

/** What a blob URL grants: the artifact `id` of run `run`, to task `task`, until `exp` (seconds). */
export type ArtifactUrlGrant = {
  readonly run: string;
  readonly id: number;
  readonly task: number;
  readonly exp: number;
} & ({ readonly purpose: "upload"; readonly uploadId: string } | { readonly purpose: "download" });

export type ArtifactUrlCheck =
  | { readonly ok: true; readonly grant: ArtifactUrlGrant }
  | {
      readonly ok: false;
      readonly reason: "malformed" | "purpose" | "kid" | "signature" | "expired" | "lifetime";
    };

const encoder = new TextEncoder();
const RUN_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const COUNT = /^[1-9][0-9]{0,15}$/;
const TIME = /^(0|[1-9][0-9]{0,15})$/;
const KID = /^[0-9a-f]{16}$/;
const UPLOAD_ID = /^[\x21-\x7e]{1,1024}$/;
const SIGNED = ["u", "d", "t", "exp", "kid", "sig"] as const;

const isCount = (n: number) => Number.isSafeInteger(n) && n > 0;

/** The bytes a signature covers: one JSON array, so no field can run into the next. */
function message(grant: ArtifactUrlGrant, kid: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    JSON.stringify([
      "fyrden-ci-artifact-url:v1",
      grant.purpose,
      grant.run,
      grant.id,
      grant.purpose === "upload" ? grant.uploadId : "d=1",
      grant.exp,
      grant.task,
      kid,
    ]),
  ) as Uint8Array<ArrayBuffer>;
}

/** The path and signed query of `grant`, under `key`: append it to an origin. */
export async function signArtifactUrl(
  grant: ArtifactUrlGrant,
  key: KeyringKey<CiSigningKey>,
): Promise<string> {
  if (
    !RUN_ID.test(grant.run) ||
    !isCount(grant.id) ||
    !isCount(grant.task) ||
    !Number.isSafeInteger(grant.exp) ||
    grant.exp < 0 ||
    (grant.purpose === "upload" && !UPLOAD_ID.test(grant.uploadId))
  )
    throw new Error("artifact URL fields are not well formed");
  const signature = await crypto.subtle.sign("HMAC", key.key.artifactUrl, message(grant, key.id));
  const query = new URLSearchParams();
  if (grant.purpose === "upload") query.set("u", grant.uploadId);
  else query.set("d", "1");
  query.set("t", String(grant.task));
  query.set("exp", String(grant.exp));
  query.set("kid", key.id);
  query.set("sig", toBase64Url(new Uint8Array(signature)));
  return `${ARTIFACT_BLOB_PREFIX}${grant.run}/${grant.id}?${query}`;
}

/**
 * Whether `url` is a blob URL for `purpose` signed under a key in `keys` and
 * valid at `now` (milliseconds), until `exp`, exclusive. A signed parameter
 * given twice, or both purposes at once, is malformed.
 */
export async function verifyArtifactUrl(
  url: URL,
  purpose: ArtifactUrlPurpose,
  keys: CiSigningKeys,
  now: number,
): Promise<ArtifactUrlCheck> {
  if (!url.pathname.startsWith(ARTIFACT_BLOB_PREFIX)) return { ok: false, reason: "malformed" };
  const [run = "", idText = "", ...rest] = url.pathname
    .slice(ARTIFACT_BLOB_PREFIX.length)
    .split("/");
  if (rest.length > 0 || !RUN_ID.test(run) || !COUNT.test(idText))
    return { ok: false, reason: "malformed" };
  const params = url.searchParams;
  if (SIGNED.some((name) => params.getAll(name).length > 1))
    return { ok: false, reason: "malformed" };
  const [u, d, t, exp, kid, sig] = SIGNED.map((name) => params.get(name));
  if (t == null || exp == null || kid == null || sig == null || !COUNT.test(t) || !TIME.test(exp))
    return { ok: false, reason: "malformed" };
  if ((u == null) === (d == null) || (d != null && d !== "1"))
    return { ok: false, reason: "malformed" };
  if (u != null && !UPLOAD_ID.test(u)) return { ok: false, reason: "malformed" };
  const signature = fromBase64Url(sig);
  if (!signature) return { ok: false, reason: "malformed" };
  const base = { run, id: Number(idText), task: Number(t), exp: Number(exp) };
  const grant: ArtifactUrlGrant =
    u != null ? { ...base, purpose: "upload", uploadId: u } : { ...base, purpose: "download" };
  if (!isCount(grant.id) || !isCount(grant.task) || !Number.isSafeInteger(grant.exp))
    return { ok: false, reason: "malformed" };
  const key = KID.test(kid) ? keys.byId.get(kid) : undefined;
  if (!key) return { ok: false, reason: "kid" };
  const signed = await crypto.subtle.verify(
    "HMAC",
    key.key.artifactUrl,
    signature,
    message(grant, key.id),
  );
  if (!signed) return { ok: false, reason: "signature" };
  if (grant.purpose !== purpose) return { ok: false, reason: "purpose" };
  if (now >= grant.exp * 1000) return { ok: false, reason: "expired" };
  const ttl = purpose === "download" ? DOWNLOAD_URL_TTL_S : MAX_RUNTIME_TTL_S;
  if (grant.exp - Math.floor(now / 1000) > ttl) return { ok: false, reason: "lifetime" };
  return { ok: true, grant };
}
