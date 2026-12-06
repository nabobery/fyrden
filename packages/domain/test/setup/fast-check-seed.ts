import fc from "fast-check";

const DEFAULT_SEED = 1;

function fastCheckSeed(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_SEED;
  const seed = Number(raw);
  if (!/^-?\d+$/.test(raw) || seed < -(2 ** 31) || seed >= 2 ** 31)
    throw new Error(`FYRDEN_FC_SEED must be a 32-bit integer, got ${JSON.stringify(raw)}`);
  return seed;
}

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
fc.configureGlobal({ seed: fastCheckSeed(env?.FYRDEN_FC_SEED) });
