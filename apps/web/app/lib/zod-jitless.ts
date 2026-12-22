import { config } from "zod/v4/core";

// Must run before any schema is built: Zod probes `new Function("")` while building an
// object schema unless `jitless` is set, and the pages' `script-src` refuses that probe
// (Firefox reports it, measured with Firefox 162 on /search).
config({ jitless: true });
