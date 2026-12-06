/**
 * Whether a secret ever appears in streamed output. Holds all the output until
 * the secret is known (it can be logged before its creator returns), then
 * only the tail a later chunk could complete it with.
 */
export class SecretWatch {
  #held = "";
  #secret = "";
  #seen = false;

  add(text: string): void {
    this.#held += text;
    this.#scan();
  }

  know(secret: string): void {
    this.#secret = secret;
    this.#scan();
  }

  get seen(): boolean {
    return this.#seen;
  }

  get heldLength(): number {
    return this.#held.length;
  }

  #scan(): void {
    if (this.#secret === "") return;
    if (this.#held.includes(this.#secret)) this.#seen = true;
    this.#held = this.#seen
      ? ""
      : this.#held.slice(Math.max(0, this.#held.length - this.#secret.length + 1));
  }
}
