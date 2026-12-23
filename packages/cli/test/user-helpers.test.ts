import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bareOrigin, secureUrl } from "../src/api.ts";
import { parseArgs } from "../src/user/args.ts";
import {
  type CliConfig,
  configPath,
  EMPTY_CONFIG,
  readConfig,
  withLogin,
  withoutLogin,
  writeConfig,
} from "../src/user/config.ts";
import { CliError } from "../src/user/errors.ts";
import { fence, fields, iso, plain, table } from "../src/user/markdown.ts";
import { parseRepoRef, repoFromRemotes, repoFromRemoteUrl } from "../src/user/remote.ts";
import { TOKEN, tempConfigHome } from "./user-fakes.ts";

const mode = async (path: string) => (await stat(path)).mode & 0o777;

describe("the user config file", () => {
  it("lives under XDG_CONFIG_HOME when it is absolute, else ~/.config", () => {
    expect(configPath({ XDG_CONFIG_HOME: "/x/cfg", HOME: "/home/u" })).toBe(
      "/x/cfg/fyrden/config.json",
    );
    expect(configPath({ XDG_CONFIG_HOME: "relative", HOME: "/home/u" })).toBe(
      "/home/u/.config/fyrden/config.json",
    );
    expect(configPath({ HOME: "/home/u" })).toBe("/home/u/.config/fyrden/config.json");
  });

  it("is written 0600 in a 0700 directory, even over a looser file and directory", async () => {
    const home = await tempConfigHome();
    try {
      const path = configPath({ XDG_CONFIG_HOME: home });
      await mkdir(join(home, "fyrden"), { mode: 0o755 });
      await writeFile(path, "{}", { mode: 0o644 });
      const config = withLogin(EMPTY_CONFIG, "https://forge.example", {
        token: TOKEN,
        principal: "alice",
      });
      await writeConfig(path, config);
      expect(await mode(path)).toBe(0o600);
      expect(await mode(join(home, "fyrden"))).toBe(0o700);
      expect(await readConfig(path)).toEqual(config);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("removes its temporary file when the write fails, leaving the config as it was", async () => {
    const home = await tempConfigHome();
    try {
      const path = configPath({ XDG_CONFIG_HOME: home });
      const before = withLogin(EMPTY_CONFIG, "https://forge.example", {
        token: TOKEN,
        principal: "alice",
      });
      await writeConfig(path, before);
      const unwritable = { ...before, current: 1n } as unknown as CliConfig;
      await expect(writeConfig(path, unwritable)).rejects.toThrow(/BigInt/);
      expect(await readdir(join(home, "fyrden"))).toEqual(["config.json"]);
      expect(await readConfig(path)).toEqual(before);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reads a missing file as no logins, and refuses a broken one without quoting it", async () => {
    const home = await tempConfigHome();
    try {
      const path = configPath({ XDG_CONFIG_HOME: home });
      expect(await readConfig(path)).toEqual(EMPTY_CONFIG);
      await mkdir(join(home, "fyrden"));
      await writeFile(path, `{"version":1,"hosts":{"https://a.example":{"token":"${TOKEN}"`);
      const error = await readConfig(path).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CliError);
      expect(String((error as Error).message)).not.toContain(TOKEN);
      for (const text of [
        `{"version":2,"current":null,"hosts":{}}`,
        `{"version":1,"current":"toString","hosts":{}}`,
        `{"version":1,"current":null,"hosts":{"https://a.example/path":{"token":"t","principal":null}}}`,
        `{"version":1,"current":null,"hosts":{"https://a.example":{"token":"has space","principal":null}}}`,
      ]) {
        await writeFile(path, text);
        await expect(readConfig(path)).rejects.toMatchObject({ code: "config_invalid" });
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("forgets a login, clearing the current host only when it was that one", () => {
    const two = withLogin(
      withLogin(EMPTY_CONFIG, "https://a.example", { token: "a", principal: null }),
      "https://b.example",
      { token: "b", principal: null },
    );
    expect(withoutLogin(two, "https://b.example")).toEqual({
      version: 1,
      current: null,
      hosts: { "https://a.example": { token: "a", principal: null } },
    });
    expect(withoutLogin(two, "https://a.example").current).toBe("https://b.example");
  });
});

describe("origins", () => {
  it.each([
    ["https://forge.example", "https://forge.example"],
    ["https://forge.example/", "https://forge.example"],
    ["http://localhost:8787", "http://localhost:8787"],
    ["http://127.0.0.1:8787/", "http://127.0.0.1:8787"],
  ])("takes %s as %s", (text, origin) => {
    expect(bareOrigin(text)).toBe(origin);
  });

  it.each([
    "http://forge.example",
    "https://forge.example/api",
    "https://user:pw@forge.example",
    "https://forge.example?x=1",
    "https://forge.example/a/..",
    "ftp://forge.example",
    "forge.example",
  ])("refuses %s", (text) => {
    expect(bareOrigin(text)).toBeUndefined();
  });

  it("secureUrl allows http only on localhost", () => {
    expect(secureUrl("http://localhost/x")?.hostname).toBe("localhost");
    expect(secureUrl("http://evil.example")).toBeUndefined();
    expect(secureUrl("https://evil.example")?.protocol).toBe("https:");
  });
});

describe("git remotes", () => {
  it.each([
    ["https://forge.example/alice/demo.git", "alice/demo"],
    ["https://forge.example/alice/demo", "alice/demo"],
    ["https://x:secret@forge.example/alice/demo/", "alice/demo"],
    ["ssh://git@forge.example:22/alice/demo.git", "alice/demo"],
    ["git@forge.example:alice/demo.git", "alice/demo"],
  ])("reads %s as %s", (url, ref) => {
    const parsed = repoFromRemoteUrl(url);
    expect(parsed && `${parsed.owner}/${parsed.repo}`).toBe(ref);
  });

  it.each([
    "https://forge.example/alice",
    "https://forge.example/a/b/c",
    "/srv/git/demo",
    "not a url://",
  ])("finds no repository in %s", (url) => {
    expect(repoFromRemoteUrl(url)).toBeUndefined();
  });

  it("prefers origin, else the only remote, and names remotes but never their URLs", () => {
    const secret = "https://u:hunter2@forge.example/a/b/c";
    expect(
      repoFromRemotes(
        new Map([
          ["upstream", "https://f/x/y"],
          ["origin", "https://f/alice/demo"],
        ]),
      ),
    ).toEqual({ owner: "alice", repo: "demo" });
    expect(repoFromRemotes(new Map([["fork", "git@f:bob/demo.git"]]))).toEqual({
      owner: "bob",
      repo: "demo",
    });
    expect(() => repoFromRemotes(new Map())).toThrow(/pass -R owner\/name/);
    expect(() =>
      repoFromRemotes(
        new Map([
          ["b", "https://f/x/y"],
          ["a", "https://f/z/w"],
        ]),
      ),
    ).toThrow(/no origin remote and several others \(a, b\)/);
    let message = "";
    try {
      repoFromRemotes(new Map([["origin", secret]]));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/remote origin's URL/);
    expect(message).not.toContain("hunter2");
  });

  it("parses -R owner/name strictly", () => {
    expect(parseRepoRef("alice/demo")).toEqual({ owner: "alice", repo: "demo" });
    for (const bad of ["alice", "a/b/c", "/demo", "a/", "a b/c"])
      expect(() => parseRepoRef(bad)).toThrow(CliError);
  });
});

describe("arguments", () => {
  it("reads flags in both forms, aliases, lists and positionals", () => {
    const args = parseArgs(
      [
        "7",
        "-R",
        "a/b",
        "--title=x",
        "--label",
        "l1",
        "--label",
        "l2",
        "--json",
        "--",
        "--not-a-flag",
      ],
      { "--title": "string", "--label": "list" },
    );
    expect(args.positionals).toEqual(["7", "--not-a-flag"]);
    expect(Object.fromEntries(args.flags)).toEqual({
      "--repo": "a/b",
      "--title": "x",
      "--label": ["l1", "l2"],
      "--json": true,
    });
  });

  it("takes the argument after a value flag as its value, even a flag's name", () => {
    expect(parseArgs(["--body", "-h"], { "--body": "string" }).flags.get("--body")).toBe("-h");
  });

  it.each([
    [["--nope"], /unknown flag --nope/],
    [["--title"], /--title needs a value/],
    [["--title", "a", "--title", "b"], /--title given twice/],
    [["--json=yes"], /--json takes no value/],
  ])("refuses %j", (argv, message) => {
    expect(() => parseArgs(argv, { "--title": "string" })).toThrow(message);
  });
});

describe("Markdown output", () => {
  it("strips escape sequences, controls and bidi overrides but keeps tabs and newlines", () => {
    expect(
      plain("\x1b[31mred\x1b[0m\tok\n\x1b]8;;https://e\x07link\x1b]8;;\x07\u202eevil\x00\x9b"),
    ).toBe("red\tok\nlinkevil");
  });

  it("escapes table cells and shows no rows plainly", () => {
    expect(
      table(
        ["A", "B"],
        [
          ["x|y", "two\nlines"],
          [null, 3],
        ],
      ),
    ).toBe("| A | B |\n|---|---|\n| x\\|y | two lines |\n| - | 3 |");
    expect(table(["A"], [])).toBe("_None._");
  });

  it("fences text longer than any backtick run in it, and writes times as ISO 8601", () => {
    expect(fence("a ```` b")).toBe("`````\na ```` b\n`````");
    expect(iso(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(iso(null)).toBe("-");
    expect(
      fields([
        ["A", 1],
        ["B", undefined],
        ["C", null],
      ]),
    ).toBe("- A: 1\n- C: -");
  });
});
