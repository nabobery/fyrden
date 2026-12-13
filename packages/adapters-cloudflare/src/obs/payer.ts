/**
 * Who pays for a billed metric's units, as cost attribution reads them:
 * - `account`: the account owning what the work acted on; `agent` is the
 *   acting agent (null for none), a breakdown that never pays.
 * - `borrowed_pack`: a fork network's shared storage and work.
 * - `deployment`: the deployment's own work (crons, sweeps, unauthenticated requests).
 * A point with no payer is written as `unknown`.
 */
export type CostPayer =
  | { readonly kind: "account"; readonly account: string; readonly agent: string | null }
  | { readonly kind: "borrowed_pack"; readonly network: string }
  | { readonly kind: "deployment" };

/** The blobs a billed point carries after its own dimensions, in this order. */
export const COST_PAYER_DIMENSIONS = ["payer_kind", "payer", "agent"] as const;

export function payerBlobs(payer: CostPayer | undefined): string[] {
  switch (payer?.kind) {
    case "account":
      return ["account", payer.account, payer.agent ?? ""];
    case "borrowed_pack":
      return ["borrowed_pack", payer.network, ""];
    case "deployment":
      return ["deployment", "", ""];
    default:
      return ["unknown", "", ""];
  }
}

/** `payer()`, or undefined when it throws: a metrics write never fails the caller. */
export function resolvePayer(
  payer: (() => CostPayer | undefined) | undefined,
): CostPayer | undefined {
  try {
    return payer?.();
  } catch {
    return undefined;
  }
}
