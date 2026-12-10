import type { TokenRecord } from "@fyrden/adapters-cloudflare/auth";
import {
  type CostPayer,
  currentInvocation,
  type Invocation,
} from "@fyrden/adapters-cloudflare/obs";

/** The deployment's own work: crons, sweeps, deletions, health checks and unauthenticated requests. */
export const DEPLOYMENT: CostPayer = { kind: "deployment" };

interface Credential {
  readonly principalId: string;
  readonly principalType: TokenRecord["principalType"];
  readonly ceilingIds: readonly string[];
  readonly act?: readonly string[];
}

/**
 * The account a credential's work is charged to, with its acting agent: the
 * user a delegated token acts for, an agent's owner for its own token, else
 * the principal itself.
 */
export function payerOfCredential(credential: Credential): CostPayer {
  const delegated = credential.act?.[0];
  if (delegated !== undefined)
    return { kind: "account", account: credential.principalId, agent: delegated };
  if (credential.principalType === "agent")
    return {
      kind: "account",
      account: credential.ceilingIds[0] ?? credential.principalId,
      agent: credential.principalId,
    };
  return { kind: "account", account: credential.principalId, agent: null };
}

/** HTTP requests the first repository they are granted charges, unless they list across repositories. */
const awaitingRepositoryOwner = new WeakSet<Invocation>();

/** Starts an HTTP request's invocation as the deployment's, until a credential or repository names its payer. */
export function startRequest(invocation: Invocation): void {
  invocation.charge(DEPLOYMENT);
  awaitingRepositoryOwner.add(invocation);
}

/** Charges the current HTTP request to `credential`'s account (see `payerOfCredential`). */
export function chargeCredential(credential: Credential): void {
  const invocation = currentInvocation();
  if (invocation !== undefined && awaitingRepositoryOwner.has(invocation))
    invocation.charge(payerOfCredential(credential));
}

/**
 * Charges the current HTTP request to the owner of the first repository it
 * is granted access to. The agent its credential named stays only when that
 * owner is the account the credential charges, so a report never shows an
 * account another account's agent. Crons, queue consumers and Durable
 * Objects keep their own payer.
 */
export function chargeRepositoryOwner(ownerId: string): void {
  const invocation = currentInvocation();
  if (invocation === undefined || !awaitingRepositoryOwner.has(invocation)) return;
  const payer = invocation.payer;
  awaitingRepositoryOwner.delete(invocation);
  invocation.charge({
    kind: "account",
    account: ownerId,
    agent: payer?.kind === "account" && payer.account === ownerId ? payer.agent : null,
  });
}

/**
 * Keeps the current HTTP request charged to its caller: a listing across
 * repositories, whose owners each get no share of it.
 */
export function keepCallerPayer(): void {
  const invocation = currentInvocation();
  if (invocation !== undefined) awaitingRepositoryOwner.delete(invocation);
}
