import { readFile } from "node:fs/promises";
import { authGroup } from "../commands/auth.ts";
import { ciGroup } from "../commands/ci.ts";
import { issueGroup } from "../commands/issue.ts";
import { prGroup } from "../commands/pr.ts";
import { nodeGit } from "../commands/push-node.ts";
import { repoGroup } from "../commands/repo.ts";
import type { Group } from "./command.ts";
import { parseRemoteConfig } from "./remote.ts";
import type { UserIo } from "./session.ts";

export const USER_GROUPS: ReadonlyMap<string, Group> = new Map(
  [authGroup, repoGroup, prGroup, issueGroup, ciGroup].map((group) => [group.name, group]),
);

function writeAll(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((done, fail) => stream.write(text, (error) => (error ? fail(error) : done())));
}

export function nodeUserIo(): UserIo {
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
      const result = await nodeGit
        .tryRun(["config", "--get-regexp", "^remote\\..*\\.url$"])
        .catch(() => ({ ok: false, stdout: "" }));
      return result.ok ? parseRemoteConfig(result.stdout) : new Map();
    },
  };
}
