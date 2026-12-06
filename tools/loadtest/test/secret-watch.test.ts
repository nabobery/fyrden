import { describe, expect, it } from "vitest";
import { SecretWatch } from "../local/secret-watch.ts";

const secret = "fyd_synthetic_0123456789";

describe("SecretWatch", () => {
  it("finds the secret in output that arrived before the secret was known", () => {
    const watch = new SecretWatch();
    watch.add(`bootstrap answered ${secret}\n`);
    expect(watch.seen).toBe(false);
    watch.know(secret);
    expect(watch.seen).toBe(true);
  });

  it("finds the secret split across chunks", () => {
    const watch = new SecretWatch();
    watch.know(secret);
    watch.add(`log ${secret.slice(0, 7)}`);
    watch.add(`${secret.slice(7)} end`);
    expect(watch.seen).toBe(true);
  });

  it("finds the secret split in half, before and after the secret is known", () => {
    const half = secret.length / 2;
    const known = new SecretWatch();
    known.know(secret);
    known.add(secret.slice(0, half));
    known.add(secret.slice(half));
    expect(known.seen).toBe(true);
    const learned = new SecretWatch();
    learned.add(secret.slice(0, half));
    learned.know(secret);
    learned.add(secret.slice(half));
    expect(learned.seen).toBe(true);
  });

  it("holds less than one secret's length once the secret is known", () => {
    const watch = new SecretWatch();
    watch.add("x".repeat(10_000));
    watch.know(secret);
    for (let i = 0; i < 1_000; i++) watch.add(`request ${i} served\n`);
    expect(watch.heldLength).toBeLessThan(secret.length);
    expect(watch.seen).toBe(false);
  });
});
