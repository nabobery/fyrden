// `pnpm demo:seed`: seeds the public demo (seed.ts) on the instance at FYRDEN_URL with the
// administrator's token in FYRDEN_ADMIN_TOKEN.
import { describe, originOf, seedDemo } from "./seed.ts";

const USAGE = `usage: FYRDEN_URL=https://<host> FYRDEN_ADMIN_TOKEN=<token> pnpm demo:seed

FYRDEN_URL          the instance's origin (fyrden-web's), https; http only on localhost
FYRDEN_ADMIN_TOKEN  an instance administrator's personal access token (never printed)
FYRDEN_DEMO_REUSE_USERS=1
                    reuse an existing ada or bo that does not hold push on demo/atlas (the
                    seed sets its role to push); without it the seed refuses such an account
FYRDEN_DEMO_REUSE_REPO=1
                    reuse an existing private demo/atlas (the seed makes it public, every
                    branch and issue included); without it the seed refuses it`;

const origin = originOf(process.env.FYRDEN_URL);
const adminToken = process.env.FYRDEN_ADMIN_TOKEN ?? "";
if (origin === null || adminToken === "") {
  console.error(USAGE);
  process.exit(2);
}
try {
  await seedDemo({
    origin,
    adminToken,
    reuseUsers: process.env.FYRDEN_DEMO_REUSE_USERS === "1",
    reuseRepo: process.env.FYRDEN_DEMO_REUSE_REPO === "1",
    log: (line) => console.log(line),
  });
} catch (error) {
  console.error(`the demo seed stopped: ${describe(error)}`);
  console.error("Fix the cause and run it again: it goes on from where it stopped.");
  process.exit(1);
}
