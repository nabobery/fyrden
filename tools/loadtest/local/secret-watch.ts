import { readFile } from "node:fs/promises";
import { basicCredentials } from "../../ci/src/push-load.ts";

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

/**
 * The forms of `token` to watch for: as is, and the Basic credentials git
 * sends (`basicCredentials`). None for an empty token, whose Basic form
 * would match every git request's.
 */
export function watchedForms(token: string): string[] {
  return token === "" ? [] : [token, basicCredentials(token)];
}

/** The tokens in a minted file, one a line; none when the file does not exist. */
export async function readMinted(file: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text.split("\n").filter((token) => token !== "");
}

/**
 * A `SecretWatch` for each of a process's output streams, all knowing the
 * same secrets: a chunk of one stream can fall between two chunks of the
 * other that split a secret. Seen when either sees one.
 */
export class OutputWatch {
  readonly #streams = { stdout: new SecretWatch(), stderr: new SecretWatch() };

  add(text: string, stream: "stdout" | "stderr"): void {
    this.#streams[stream].add(text);
  }

  know(...secrets: string[]): void {
    for (const watch of Object.values(this.#streams)) watch.know(...secrets);
  }

  hold(): void {
    for (const watch of Object.values(this.#streams)) watch.hold();
  }

  settle(): void {
    for (const watch of Object.values(this.#streams)) watch.settle();
  }

  get seen(): boolean {
    return Object.values(this.#streams).some((watch) => watch.seen);
  }
}
