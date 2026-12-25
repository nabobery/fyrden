import { readFile } from "node:fs/promises";
import { authGroup } from "../commands/auth.ts";
import { ciGroup } from "../commands/ci.ts";
import { issueGroup } from "../commands/issue.ts";
import { prGroup } from "../commands/pr.ts";
import { nodeGit } from "../commands/push-node.ts";
import { repoGroup } from "../commands/repo.ts";
import { skillsGroup } from "../commands/skills.ts";
import type { Group } from "./command.ts";
import type { UserIo } from "./session.ts";

export const USER_GROUPS: ReadonlyMap<string, Group> = new Map(
  [authGroup, repoGroup, prGroup, issueGroup, ciGroup, skillsGroup].map((group) => [
    group.name,
    group,
  ]),
);

function writeAll(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((done, fail) => stream.write(text, (error) => (error ? fail(error) : done())));
}

export function nodeUserIo(cwd: string = process.cwd()): UserIo {
  return {
    env: process.env,
    fetch,
    out: (text) => writeAll(process.stdout, text),
    err: (text) => writeAll(process.stderr, text),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    readFile: (path) => readFile(path, "utf8"),
    gitRemotes: async () => {
      const listed = await nodeGit
        .tryRun(["-C", cwd, "remote"])
        .catch(() => ({ ok: false, stdout: "" }));
      const remotes = new Map<string, string>();
      if (!listed.ok) return remotes;
      for (const name of listed.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)) {
        // get-url expands insteadOf rewrites (verified: https://git-scm.com/docs/git-remote).
        const url = await nodeGit.tryRun(["-C", cwd, "remote", "get-url", "--", name]);
        if (url.ok) remotes.set(name, url.stdout.trim());
      }
      return remotes;
    },
  };
}
