/*
 * A job's secrets at its assignment: asked of the repository's account
 * object, which answers them sealed with the wrapped data keys that open
 * them, and opened here with the CI master keys. The values exist only in
 * the memory of the request that assigns the task.
 */
import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import {
  deploymentSubject,
  MAX_CI_VALUE_BYTES,
  MAX_ENVIRONMENT_VARIABLES_BYTES,
} from "@fyrden/domain";
import {
  MASK_SECRET_MAX_TEXT_BYTES,
  MASK_SECRET_MAX_VALUES,
  MASK_SECRET_MAX_VARIANT_BYTES,
  type SecretMaskOffer,
  type SecretReferences,
} from "@fyrden/domain/ci";
import { type CiKeyring, openSecretValue, unwrapDataKey } from "../../ci/envelope.js";
import { type CiSecretsDelivery, MAX_DELIVERED_SECRETS } from "../org/ci-secrets.js";
import type { SecretMasksAnswer } from "./logs.js";

/** A secret opened for a job, with where it was read from, for the delivery audit. */
export interface DeliveredSecret extends SecretMaskOffer {
  /** `org` or the repository id. */
  readonly scope: string;
  /** Its data key generation. */
  readonly generation: number;
}

export type ReadSecrets =
  | { readonly ok: true; readonly secrets: readonly DeliveredSecret[] }
  /** Some do not open: their names, never their values. */
  | { readonly ok: false; readonly code: "secrets_unavailable"; readonly names: readonly string[] }
  /** Their value text, counting each, is more than a job is given: their names and sizes, unopened. */
  | {
      readonly ok: false;
      readonly code: "secrets_oversize";
      readonly secrets: readonly { readonly name: string; readonly bytes: number }[];
    }
  /** More secrets than one job is given (`MAX_DELIVERED_SECRETS`): how many, unopened. */
  | { readonly ok: false; readonly code: "secrets_too_many"; readonly count: number }
  /** The account object failed or refused: nothing is known, so nothing is decided. */
  | { readonly ok: false; readonly code: "unreachable"; readonly reason: string };

const MAX_DELIVERED = MAX_DELIVERED_SECRETS;

/**
 * Value text a job is given at most, counting each secret, equal values
 * too: twice the masks' `MASK_SECRET_MAX_TEXT_BYTES`, so names that share a
 * value are delivered, while what one delivery reads stays bounded. Equal
 * values are known only once opened (each is sealed apart); the masks then
 * cap the distinct ones. Proposed.
 */
export const DELIVERY_MAX_TEXT_BYTES = 2 * MASK_SECRET_MAX_TEXT_BYTES;

/**
 * Sealed base64 length; AES-GCM's default 128-bit tag is verified:
 * https://w3c.github.io/webcrypto/#aes-gcm-operations.
 */
const sealedChars = (bytes: number) => 4 * Math.ceil((bytes + 16) / 3);

/**
 * The memory masking and encoding a delivery take beside its read, bound by
 * the masks' caps whatever the task has had: its stored secret masks, which
 * a re-offer opens (up to `MASK_SECRET_MAX_TEXT_BYTES` of value text, read
 * as sealed base64 text at 2 bytes a character, and opened at up to 2 bytes
 * a UTF-8 byte), the new masks sealed the same way (their bytes, and the
 * text), the encoded task holding every delivered value, and 1 KiB a mask
 * for rows' ids and structure and the masked forms counted one value at a
 * time. About 3 MiB. Proposed.
 */
export const DELIVERY_MASKING_BYTES =
  2 * 2 * Math.ceil((4 * (MASK_SECRET_MAX_TEXT_BYTES + MASK_SECRET_MAX_VALUES * 16)) / 3) +
  2 * 2 * MASK_SECRET_MAX_TEXT_BYTES +
  DELIVERY_MAX_TEXT_BYTES +
  1024 * MASK_SECRET_MAX_VALUES;

/**
 * What a job's answer from its account may carry, for `refs`: the secrets
 * it can name (`all`: every one a job can be given), their values' text
 * (`bytes`, which the account compares each value's exact size against),
 * and the base64 text of their sealed values. A job is given
 * `DELIVERY_MAX_TEXT_BYTES` of value text at most, so no more is ever read.
 */
export function deliveryBound(refs: SecretReferences): {
  count: number;
  bytes: number;
  sealedChars: number;
} {
  const count = Math.min(refs.kind === "all" ? MAX_DELIVERED : refs.names.length, MAX_DELIVERED);
  const bytes = Math.min(count * MAX_CI_VALUE_BYTES, DELIVERY_MAX_TEXT_BYTES);
  // Each value's base64 rounds up to 4 characters past its share of the text.
  return { count, bytes, sealedChars: Math.ceil((4 * bytes) / 3) + count * (sealedChars(0) + 4) };
}

/**
 * The run object's memory delivering `refs` takes at most: the sealed text
 * as the answer is received and as it is kept (2 bytes a character), its
 * decoded bytes, the opened values (up to 2 bytes a UTF-8 byte as strings),
 * 1 KiB a secret for names and the answer's structure, and
 * `DELIVERY_MASKING_BYTES`. Proposed.
 */
export function deliveryMemory(refs: SecretReferences): number {
  const bound = deliveryBound(refs);
  return 2 * 2 * bound.sealedChars + 3 * bound.bytes + 1024 * bound.count + DELIVERY_MASKING_BYTES;
}

/**
 * The secrets `refs` names (every eligible one for `all`) of repository
 * `repoId` of account `accountId`, opened. A value that does not open (its
 * data key's master key gone, or a ciphertext that fails) makes the answer
 * `secrets_unavailable`, naming every such secret; secrets whose values
 * are past `deliveryBound`'s text are not sent, and the answer is
 * `secrets_oversize`. Never logs: a failure is answered as a stable reason.
 */
export async function readSecrets(
  env: Env,
  keys: CiKeyring,
  accountId: string,
  repoId: string,
  refs: SecretReferences,
  metrics: Metrics,
): Promise<ReadSecrets> {
  const bound = deliveryBound(refs);
  metrics.count("do.request", { class: "OrgDO", method: "ciSecretsFor" });
  const asked = await env.ORG.getByName(accountId)
    .ciSecretsFor(repoId, refs, bound.bytes)
    .then(
      (value) => ({ value }),
      () => ({ error: true }),
    );
  // The exception's text is not kept: it may carry what the account object was handling.
  if ("error" in asked) return { ok: false, code: "unreachable", reason: "account_failed" };
  const answer = asked.value;
  if (!answer.ok) return { ok: false, code: "unreachable", reason: answer.code };
  return openDelivery(keys, accountId, refs, answer.value);
}

/**
 * Opens a delivery an account object answered for `refs`: refused unopened
 * when past what `refs` may carry (`deliveryBound`).
 */
export async function openDelivery(
  keys: CiKeyring,
  accountId: string,
  refs: SecretReferences,
  delivery: CiSecretsDelivery,
): Promise<ReadSecrets> {
  const bound = deliveryBound(refs);
  if (delivery.tooMany !== undefined)
    return { ok: false, code: "secrets_too_many", count: delivery.tooMany };
  if (delivery.oversize) return { ok: false, code: "secrets_oversize", secrets: delivery.oversize };
  // The account object keeps to the bound; an answer past it is refused unopened.
  let chars = 0;
  for (const e of delivery.entries) chars += e.ciphertext.length;
  if (chars > bound.sealedChars || delivery.entries.length > bound.count)
    return { ok: false, code: "unreachable", reason: "answer_past_bound" };
  const answer = { value: delivery };
  const dataKeys = new Map<number, Uint8Array | undefined>();
  try {
    for (const key of answer.value.dataKeys)
      dataKeys.set(
        key.generation,
        await unwrapDataKey(keys, { accountId, generation: key.generation }, key),
      );
    const secrets: DeliveredSecret[] = [];
    const unavailable: string[] = [];
    for (const e of answer.value.entries) {
      const dataKey = dataKeys.get(e.generation);
      const value =
        dataKey &&
        (await openSecretValue(
          dataKey,
          { accountId, scope: e.scope, name: e.name, generation: e.generation },
          e,
        ));
      if (value === undefined) unavailable.push(e.name);
      else secrets.push({ name: e.name, value, scope: e.scope, generation: e.generation });
    }
    if (unavailable.length > 0)
      return { ok: false, code: "secrets_unavailable", names: unavailable };
    return { ok: true, secrets };
  } finally {
    for (const key of dataKeys.values()) key?.fill(0);
  }
}

const LISTED = 10;

function listed(items: readonly string[]): string {
  const shown = items.slice(0, LISTED).join(", ");
  return items.length > LISTED ? `${shown} and ${items.length - LISTED} more` : shown;
}

/** The job's error when secrets do not open: their names. */
export function unavailableError(names: readonly string[]): string {
  return `secrets_unavailable: these secrets do not open: set them again (${listed(names)})`;
}

const LIMITS: Record<Extract<SecretMasksAnswer, { code: "secrets_unmaskable" }>["limit"], string> =
  {
    values: `${MASK_SECRET_MAX_VALUES} values`,
    bytes: `${MASK_SECRET_MAX_TEXT_BYTES / 1024} KiB of value text`,
    variants: `${MASK_SECRET_MAX_VARIANT_BYTES / 1024} KiB of masked forms`,
  };

/** The job's error when secrets' value text, counting each, is more than a job is given: nothing was opened. */
export function oversizeError(
  secrets: Extract<ReadSecrets, { code: "secrets_oversize" }>["secrets"],
): string {
  return `secrets_unmaskable: these secrets are more than a job is given, ${DELIVERY_MAX_TEXT_BYTES / 1024} KiB of value text counting each secret: ${listed(
    secrets.map((s) => `${s.name} (${s.bytes} bytes)`),
  )}`;
}

/** The job's error when secrets do not fit its mask budget: their names and sizes. */
export function unmaskableError(
  refused: Extract<SecretMasksAnswer, { code: "secrets_unmaskable" }>,
): string {
  return `secrets_unmaskable: these secrets are past a job's mask budget of ${LIMITS[refused.limit]}: ${listed(
    refused.secrets.map(
      (s) => `${s.name} (${s.bytes} bytes, ${s.variantBytes} bytes of masked forms)`,
    ),
  )}`;
}

/**
 * The memory a job's environment variables take beside its secrets: the
 * answer as received and as strings (2 bytes a UTF-16 unit, twice), and the
 * task's map holding them. Proposed.
 */
export const ENVIRONMENT_VARIABLES_MEMORY = 6 * MAX_ENVIRONMENT_VARIABLES_BYTES;

export type ReadEnvironment =
  | {
      readonly ok: true;
      /** The environment's generation, or 0 when the job runs in none (it does not exist). */
      readonly generation: number;
      readonly vars: Readonly<Record<string, string>>;
      /** The job's secrets, when it reads any: the environment's over the others. */
      readonly delivery?: ReadSecrets;
    }
  /** The job's ref may not deploy there, or the environment cannot be made: the job fails. */
  | {
      readonly ok: false;
      readonly code: "environment_ref_denied" | "environment_quota_full";
      readonly error: string;
    }
  /** The repository or the account object failed or refused: nothing is decided. */
  | { readonly ok: false; readonly code: "unreachable"; readonly reason: string };

/**
 * Admits a job to its environment: the run's ref (`deploymentSubject`)
 * checked against the environment's policy, with the repository's
 * protection read now, and the environment made when it does not exist and
 * the run is trusted. A trusted run's job gets the environment's variables
 * and, when `readsSecrets`, its secrets with the repository's and the
 * organization's, opened. Never logs a value.
 */
export async function readEnvironment(
  env: Env,
  keys: CiKeyring,
  accountId: string,
  repoId: string,
  request: {
    readonly trusted: boolean;
    readonly refs: SecretReferences;
    readonly environment: { readonly name: string; readonly ref: string; readonly bound?: number };
  },
  readsSecrets: boolean,
  metrics: Metrics,
): Promise<ReadEnvironment> {
  const subject = deploymentSubject(request.environment.ref);
  let protection = { protectedBranch: false, anyProtected: false };
  if (subject.kind === "branch") {
    metrics.count("do.request", { class: "RepoDO", method: "deploymentProtection" });
    const read = await env.REPO.getByName(repoId)
      .deploymentProtection(subject.name)
      .then(
        (value) => ({ value }),
        () => undefined,
      );
    if (!read) return { ok: false, code: "unreachable", reason: "repository_failed" };
    protection = read.value;
  }
  const bound = deliveryBound(request.refs);
  metrics.count("do.request", { class: "OrgDO", method: "ciEnvironmentAdmission" });
  const asked = await env.ORG.getByName(accountId)
    .ciEnvironmentAdmission({
      repoId,
      name: request.environment.name,
      subject,
      protection,
      // Only a first admission makes one: an instance bound already keeps what it found.
      create: request.trusted && request.environment.bound === undefined,
      ...(readsSecrets && { secrets: { refs: request.refs, maxBytes: bound.bytes } }),
      vars: request.trusted,
    })
    .then(
      (value) => ({ value }),
      () => undefined,
    );
  if (!asked) return { ok: false, code: "unreachable", reason: "account_failed" };
  if (!asked.value.ok) return { ok: false, code: "unreachable", reason: asked.value.code };
  const { admission, secrets, vars } = asked.value.value;
  // The protection was read before the policy: an admission that rests on no branch being
  // protected holds only if that is still so, read again now. Otherwise nothing is opened, and the
  // job is offered again, checked against both as they are then.
  if (admission.kind === "admitted" && admission.byFallback && subject.kind === "branch") {
    metrics.count("do.request", { class: "RepoDO", method: "deploymentProtection" });
    const again = await env.REPO.getByName(repoId)
      .deploymentProtection(subject.name)
      .then(
        (value) => value,
        () => undefined,
      );
    if (!again) return { ok: false, code: "unreachable", reason: "repository_failed" };
    if (again.anyProtected) return { ok: false, code: "unreachable", reason: "protection_changed" };
  }
  if (admission.kind === "denied")
    return {
      ok: false,
      code: "environment_ref_denied",
      error: `environment_ref_denied: ${describeSubject(request.environment.ref)} may not deploy to environment ${admission.name} (${POLICIES[admission.policy]})`,
    };
  if (admission.kind === "full")
    return {
      ok: false,
      code: "environment_quota_full",
      error: `environment_quota_full: environment ${request.environment.name} does not exist and the repository has as many environments as it may`,
    };
  const varsBytes = Object.entries(vars ?? {}).reduce((n, [k, v]) => n + k.length + v.length, 0);
  if (varsBytes > MAX_ENVIRONMENT_VARIABLES_BYTES)
    return { ok: false, code: "unreachable", reason: "answer_past_bound" };
  return {
    ok: true,
    generation: admission.generation ?? 0,
    vars: vars ?? {},
    ...(secrets && { delivery: await openDelivery(keys, accountId, request.refs, secrets) }),
  };
}

const POLICIES = {
  all: "every ref may deploy",
  protected: "only protected branches may deploy",
  custom: "only refs its branch and tag name patterns match may deploy",
} as const;

function describeSubject(ref: string): string {
  const subject = deploymentSubject(ref);
  return subject.kind === "pull"
    ? `${ref || "the run's ref"}, which is not a branch or tag,`
    : `${subject.kind} ${subject.name}`;
}

/** The job's error when it would get more secrets than a job is given: nothing was opened. */
export function tooManyError(count: number): string {
  return `secrets_unmaskable: the job would get ${count} secrets, more than the ${MAX_DELIVERED_SECRETS} a job is given (its environment's, the repository's and the organization's together)`;
}

/** The job's error when its environment was deleted, or deleted and made again, since it was admitted. */
export const ENVIRONMENT_CHANGED_ERROR =
  "environment_changed: the job's environment was deleted, or deleted and made again, after the job was admitted to it";
