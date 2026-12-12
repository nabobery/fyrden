import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadRepoUrl } from "../../../ci/src/git-remote.ts";
import {
  basicAuthorization,
  gitCredentialEnv,
  redactCredentials,
  requireGitVersion,
  runGit,
} from "../../../ci/src/push-load.ts";
import type { Target } from "./config.ts";

export interface GitResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
}

export interface Git {
  /** Runs git; what it printed to stderr comes back with the token removed. */
  run(args: readonly string[], cwd: string, input?: string): Promise<GitResult>;
  must(args: readonly string[], cwd: string, input?: string): Promise<GitResult>;
  /** The repository's smart HTTP URL, with no credentials in it. */
  url(fullName: string): string;
  /** The `Authorization` header value git sends. */
  readonly authorization: string;
}

/** git as push-load runs it (`gitCredentialEnv`), with a home of its own under `scratch`. */
export async function gitFor(target: Target, scratch: string): Promise<Git> {
  const home = join(scratch, "home");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, ".gitconfig"), "");
  const env = gitCredentialEnv(process.env, home, target.token);
  await requireGitVersion(env, scratch);
  const run = async (args: readonly string[], cwd: string, input?: string) => {
    const started = performance.now();
    const result = await runGit(args, cwd, env, input);
    return {
      ...result,
      stderr: redactCredentials(result.stderr, target.token),
      ms: performance.now() - started,
    };
  };
  return {
    run,
    async must(args, cwd, input) {
      const result = await run(args, cwd, input);
      if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
      return result;
    },
    url: (fullName) => loadRepoUrl(target.origin, fullName),
    authorization: basicAuthorization(target.token),
  };
}
