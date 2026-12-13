import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { redactedMessage, type Target, target } from "../git/lib/config.ts";
import { createRepo, openPull } from "../git/lib/forge.ts";
import { gitFor } from "../git/lib/git.ts";

export async function seedApiRepo(to: Target, scratch: string, name: string): Promise<string> {
  const repo = await createRepo(to, name);
  const git = await gitFor(to, scratch);
  const work = join(scratch, "seed");
  await git.must(["init", "-q", "-b", "main", work], scratch);
  await writeFile(join(work, "README.md"), "# load\n");
  await git.must(["add", "-A"], work);
  await git.must(["commit", "-q", "-m", "first"], work);
  await git.must(["tag", "v1"], work);
  await git.must(["switch", "-q", "-c", "topic"], work);
  await writeFile(join(work, "topic.txt"), "topic\n");
  await git.must(["add", "-A"], work);
  await git.must(["commit", "-q", "-m", "topic"], work);
  await git.must(
    ["push", "-q", "--", git.url(repo), "main:main", "topic:topic", "v1:refs/tags/v1"],
    work,
  );
  await openPull(to, repo, "topic", "main");
  return repo;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const to = target(process.env);
  const name = process.argv[2] ?? `loadtest-api-${Date.now().toString(36)}`;
  const scratch = await mkdtemp(join(tmpdir(), "fyrden-loadtest-seed-"));
  try {
    console.log(`FYRDEN_LOADTEST_REPO=${await seedApiRepo(to, scratch, name)}`);
  } catch (error) {
    console.error(`seeding failed: ${redactedMessage(error, to.tokens)}`);
    process.exitCode = 1;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
