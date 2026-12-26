// `pnpm demo:seed`: seeds the public demo (seed.ts) on the instance at FYRDEN_URL with the
// administrator's token in FYRDEN_ADMIN_TOKEN.
import { describe, originOf, seedDemo } from "./seed.ts";

const USAGE = `usage: FYRDEN_URL=https://<host> FYRDEN_ADMIN_TOKEN=<token> pnpm demo:seed

FYRDEN_URL          the instance's origin (fyrden-web's), https; http only on localhost
FYRDEN_ADMIN_TOKEN  an instance administrator's personal access token (never printed)`;

const origin = originOf(process.env.FYRDEN_URL);
const adminToken = process.env.FYRDEN_ADMIN_TOKEN ?? "";
if (origin === null || adminToken === "") {
  console.error(USAGE);
  process.exit(2);
}
try {
  await seedDemo({ origin, adminToken, log: (line) => console.log(line) });
} catch (error) {
  console.error(`the demo seed stopped: ${describe(error)}`);
  console.error("Fix the cause and run it again: it goes on from where it stopped.");
  process.exit(1);
}
