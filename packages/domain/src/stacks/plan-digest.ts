/** What a stack land acts on, as a preview answers it and a start confirms it. */
export interface StackLandPlanIdentity {
  readonly trunk: string;
  readonly method: "merge" | "squash" | "rebase";
  readonly upToPull: number | null;
  readonly stopOnLayer: number | null;
  /** Merged layers the open ones sit on, bottom first. */
  readonly merged: readonly {
    readonly number: number;
    readonly headRef: string;
    readonly headSha: string;
  }[];
  /** The open layers, bottom first. */
  readonly layers: readonly {
    readonly number: number;
    readonly baseRef: string;
    readonly headRef: string;
    readonly headSha: string;
  }[];
}

export const STACK_LAND_PLAN_DIGEST = /^v1:[0-9a-f]{64}$/;

/**
 * The identity as one canonical string. The trunk's tip and the layers' readiness are not in
 * it: the land verifies both as it goes. Open layers above the one past `upToPull` are not
 * either, as the land never touches them.
 */
export function stackLandPlanPreimage(identity: StackLandPlanIdentity): string {
  const last = identity.layers.findIndex((l) => l.number === identity.upToPull);
  const touched = last === -1 ? identity.layers : identity.layers.slice(0, last + 2);
  return JSON.stringify([
    1,
    identity.trunk,
    identity.method,
    identity.upToPull,
    identity.stopOnLayer,
    identity.merged.map((m) => [m.number, m.headRef, m.headSha]),
    touched.map((l) => [l.number, l.baseRef, l.headRef, l.headSha]),
  ]);
}

export async function stackLandPlanDigest(identity: StackLandPlanIdentity): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(stackLandPlanPreimage(identity)),
  );
  const hex = [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `v1:${hex}`;
}
