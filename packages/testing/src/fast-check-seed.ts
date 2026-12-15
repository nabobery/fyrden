import fc from "fast-check";

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;

export function propertySeed(fixed: number): number {
  const raw = env?.FYRDEN_FC_SEED;
  if (raw === undefined || raw === "") return fixed;
  const seed = Number(raw);
  if (!/^-?\d+$/.test(raw) || seed < -(2 ** 31) || seed >= 2 ** 31)
    throw new Error(`FYRDEN_FC_SEED must be a 32-bit integer, got ${JSON.stringify(raw)}`);
  return seed;
}

fc.configureGlobal({ seed: propertySeed(1) });
