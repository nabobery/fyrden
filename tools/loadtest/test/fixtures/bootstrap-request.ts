import { directRequest } from "../../git/lib/direct.ts";

const headers: Record<string, string> = {};
if (process.env.FORGE_TEST_AUTH === "1")
  headers["X-Fyrden-Bootstrap-Secret"] = process.env.FYRDEN_LOADTEST_TOKEN as string;
try {
  await directRequest(process.env.FORGE_TEST_ORIGIN as string, { headers });
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 2;
}
