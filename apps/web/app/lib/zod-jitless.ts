import { config } from "zod/v4/core";

// Must run before any schema is built: Zod 4.6.7 probes `new Function("")` while building an
// object schema unless `jitless` is set (measured: `v4/core/schemas.js` $ZodObject and
// `v4/core/util.js` allowsEval), and the pages' `script-src` refuses that probe (measured:
// Firefox 162 reports it on /search).
config({ jitless: true });
