import { describe, expect, it } from "vitest";
import { SecretWatch } from "../local/secret-watch.ts";

const secret = "fyd_synthetic_0123456789";
const second = "fyd_synthetic_second_abcdefghij";
const third = "fyd_synthetic_third_xyz";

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
    watch.settle();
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

  it("finds a secret learned after another, logged before either was known", () => {
    const watch = new SecretWatch();
    watch.add(`minted ${second}\n`);
    watch.know(secret);
    watch.add("x".repeat(1_000));
    expect(watch.seen).toBe(false);
    watch.know(second);
    expect(watch.seen).toBe(true);
  });

  it("finds each of several secrets in later output", () => {
    for (const leaked of [secret, second, third]) {
      const watch = new SecretWatch();
      watch.know(secret, second, third);
      watch.settle();
      watch.add(`request served\n${leaked.slice(0, 5)}`);
      watch.add(`${leaked.slice(5)}\n`);
      expect(watch.seen, leaked).toBe(true);
    }
  });

  it("holds all output again after hold, for a secret learned before it settles", () => {
    const watch = new SecretWatch();
    watch.know(secret);
    watch.settle();
    watch.hold();
    watch.add(`scenario minted ${third}\n`);
    watch.add("y".repeat(5_000));
    watch.know(third);
    expect(watch.seen).toBe(true);
  });

  it("keeps no output for a secret learned after it settled", () => {
    const watch = new SecretWatch();
    watch.know(secret);
    watch.settle();
    watch.add(`${third}\n${"z".repeat(100)}`);
    watch.know(third);
    expect(watch.seen).toBe(false);
  });

  it("holds less than the longest secret's length once settled", () => {
    const watch = new SecretWatch();
    watch.add("x".repeat(10_000));
    watch.know(secret, second);
    watch.settle();
    for (let i = 0; i < 1_000; i++) watch.add(`request ${i} served\n`);
    expect(watch.heldLength).toBeLessThan(second.length);
    expect(watch.seen).toBe(false);
  });

  it("ignores an empty secret", () => {
    const watch = new SecretWatch();
    watch.add("anything");
    watch.know("");
    expect(watch.seen).toBe(false);
  });
});
