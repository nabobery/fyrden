import { call, cancelRun } from "../../git/lib/forge.ts";
import { runScenario } from "../../git/lib/scenario.ts";

await runScenario("cancel", [], async (context) => {
  const repo = await context.repo("cancel");
  if (process.env.CANCEL_TEST_USER === "1") await context.user("u");
  if (process.env.CANCEL_TEST_RUN === "1")
    context.beforeCleanup(() => cancelRun(context.target, repo, "7"));
  if (process.env.CANCEL_TEST_GIT === "1")
    await context.git.run(["ls-remote", "--", context.git.url(repo)], context.scratch);
  if (process.env.CANCEL_TEST_HELD === "1") await call(context.target, "GET", "/held");
  // Holds the run open until the test's signal ends it; stdin closes if the test goes first.
  if (process.env.CANCEL_TEST_HOLD !== "0")
    await new Promise((done) => process.stdin.once("close", done).resume());
  return { settings: {}, values: {} };
});
