/**
 * Whether any of several secrets ever appears in streamed output. A secret
 * can be logged before its creator returns it, so while holding (from the
 * start, and again after `hold`) all the output is kept, and a secret
 * learned then is looked for in all of it. `settle` stops holding: from
 * then on only the tail a later chunk could complete a known secret with is
 * kept.
 */
export class SecretWatch {
  #held = "";
  #secrets = new Set<string>();
  #longest = 0;
  #holding = true;
  #seen = false;

  add(text: string): void {
    if (this.#seen) return;
    const scanned = this.#held.slice(Math.max(0, this.#held.length - this.#longest + 1)) + text;
    this.#held += text;
    this.#find(scanned, this.#secrets);
    this.#trim();
  }

  know(...secrets: string[]): void {
    const learned = secrets.filter((s) => s !== "" && !this.#secrets.has(s));
    for (const secret of learned) {
      this.#secrets.add(secret);
      this.#longest = Math.max(this.#longest, secret.length);
    }
    this.#find(this.#held, learned);
    this.#trim();
  }

  /** Keeps all output from now on, until `settle`, for secrets learned meanwhile. */
  hold(): void {
    this.#holding = true;
  }

  settle(): void {
    this.#holding = false;
    this.#trim();
  }

  get seen(): boolean {
    return this.#seen;
  }

  get heldLength(): number {
    return this.#held.length;
  }

  #find(text: string, secrets: Iterable<string>): void {
    for (const secret of secrets) if (text.includes(secret)) this.#seen = true;
  }

  #trim(): void {
    if (this.#seen) this.#held = "";
    else if (!this.#holding)
      this.#held = this.#held.slice(Math.max(0, this.#held.length - this.#longest + 1));
  }
}
