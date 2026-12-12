import { describe, expect, it } from "vitest";
import { gitHttpRemote, loadRepoUrl } from "../src/git-remote.ts";

describe("Git HTTP remotes", () => {
  it.each(["http://127.0.0.1:4567/team/project.git", "https://host/team/project.git"])(
    "accepts %s",
    (value) => {
      expect(gitHttpRemote(value)).toBe(value);
    },
  );
  it.each([
    "--help",
    "file:///tmp/project",
    "ssh://host/project",
    " http://host/project",
    "https://host:invalid/repo",
  ])("rejects invalid remotes (case %#)", (value) => {
    expect(() => gitHttpRemote(value)).toThrow(/^Invalid Git HTTP remote$/);
  });
  it("keeps a load run on its configured origin", () => {
    expect(loadRepoUrl("https://host/", "team/project")).toBe("https://host/team/project.git");
    for (const repo of ["/other/project", "team\\project", "../project", "team/project?query"])
      expect(() => loadRepoUrl("https://host", repo)).toThrow();
    for (const origin of ["file:///tmp", "https://user:password@host", "https://host/path"])
      expect(() => loadRepoUrl(origin, "team/project")).toThrow();
  });
});
