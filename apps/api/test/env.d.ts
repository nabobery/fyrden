import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      /** Test-only binding set in vitest.config.ts. */
      DIRECTORY_MIGRATIONS: D1Migration[];
      /** Test-only binding set in vitest.config.ts. */
      ORG_MIGRATIONS: D1Migration[];
      /** Test-only empty database set in vitest.config.ts. */
      REFERENCE_DIRECTORY: D1Database;
      /** Test-only empty database set in vitest.config.ts. */
      REFERENCE_ORG: D1Database;
    }
  }
}
