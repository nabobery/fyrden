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
  readonly #split = new Set<string>();

  admit(repoId: string, publicGen: number): void {
    const held = this.#held.get(repoId);
    if (held !== undefined && held !== publicGen) this.#split.add(repoId);
    this.#held.set(repoId, publicGen);
  }

  has(repoId: string): boolean {
    return this.#held.has(repoId);
  }

  /** The count `repoId` was let in at; undefined when it was not, or was at two. */
  generationOf(repoId: string): number | undefined {
    return this.#split.has(repoId) ? undefined : this.#held.get(repoId);
  }

  get empty(): boolean {
    return this.#held.size === 0;
  }

  /** Whether every repository is public now at the count it was let in at; false for one that cannot answer. */
  async stand(env: Env, metrics?: Metrics): Promise<boolean> {
    return (await this.standing(env, metrics)).size === this.#held.size;
  }

  /** Those of the repositories public now at the count they were let in at. */
  async standing(env: Env, metrics?: Metrics): Promise<ReadonlySet<string>> {
    const answers = await Promise.all(
      [...this.#held].map(async ([repoId, publicGen]) => {
        if (this.#split.has(repoId)) return undefined;
        metrics?.count("do.request", { class: "RepoDO", method: "visibilityState" });
        try {
          const state = await env.REPO.getByName(repoId).visibilityState();
          const stands =
            typeof state === "object" && state.visibility === "public" && state.gen === publicGen;
          return stands ? repoId : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    return new Set(answers.filter((id) => id !== undefined));
  }
}
