import type { Metrics } from "@fyrden/adapters-cloudflare/obs";

/**
 * The repositories one request reads only because they are public, each
 * at the count of visibility changes its object had when `authorize` let
 * the caller in. Security: what the request read stands only if each is
 * still public at that count once it has read (`stand`); else it answers
 * as for a missing repository, so a repository made private, even made
 * public again, shows nothing written meanwhile.
 */
export class PublicReads {
  readonly #held = new Map<string, number>();
  #split = false;

  admit(repoId: string, publicGen: number): void {
    const held = this.#held.get(repoId);
    if (held !== undefined && held !== publicGen) this.#split = true;
    this.#held.set(repoId, publicGen);
  }

  has(repoId: string): boolean {
    return this.#held.has(repoId);
  }

  get empty(): boolean {
    return this.#held.size === 0;
  }

  /** Whether every repository is public now at the count it was let in at; false for one that cannot answer. */
  async stand(env: Env, metrics?: Metrics): Promise<boolean> {
    if (this.#split) return false;
    const answers = await Promise.all(
      [...this.#held].map(async ([repoId, publicGen]) => {
        metrics?.count("do.request", { class: "RepoDO", method: "visibilityState" });
        try {
          const state = await env.REPO.getByName(repoId).visibilityState();
          return (
            typeof state === "object" && state.visibility === "public" && state.gen === publicGen
          );
        } catch {
          return false;
        }
      }),
    );
    return answers.every(Boolean);
  }
}
