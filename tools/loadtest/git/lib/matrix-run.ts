interface MatrixRunOptions {
  readonly cancel: (id: string) => Promise<void>;
  readonly beforeCleanup: (work: () => Promise<unknown>) => void;
  readonly keep: boolean;
}

/**
 * The workflow run a matrix scenario starts. The first id `learn` is given is
 * its id, and unless `keep`, cancelling it is registered with `beforeCleanup`
 * right then, so a signal from there on still cancels it before its
 * repository is deleted. It is cancelled at most once, however often asked.
 */
export class MatrixRun {
  readonly #options: MatrixRunOptions;
  #id: string | undefined;
  #cancelled: Promise<string | undefined> | undefined;

  constructor(options: MatrixRunOptions) {
    this.#options = options;
  }

  get id(): string | undefined {
    return this.#id;
  }

  learn(id: string): void {
    if (this.#id !== undefined) return;
    this.#id = id;
    if (this.#options.keep) return;
    this.#options.beforeCleanup(async () => {
      const failure = await this.cancelled();
      if (failure !== undefined) throw new Error(failure);
    });
  }

  /** Cancels the run if it is known and not kept; the failure's message, if it failed. */
  cancelled(): Promise<string | undefined> {
    const id = this.#id;
    if (id === undefined || this.#options.keep) return Promise.resolve(undefined);
    this.#cancelled ??= this.#options.cancel(id).then(
      () => undefined,
      (error: Error) => error.message,
    );
    return this.#cancelled;
  }
}
