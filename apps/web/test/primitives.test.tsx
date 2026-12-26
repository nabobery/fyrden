import { renderToString } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { CodePath, LINKED_FOLDERS } from "../app/components/code-path.js";
import { FilterTabs } from "../app/components/filter-tabs.js";
import { Identity, initialsOf, Principal } from "../app/components/identity.js";
import { foldersFirst, Listing } from "../app/components/listing.js";
import { MergeOutcome } from "../app/components/merge-box.js";
import { Message } from "../app/components/message.js";
import { PullHeader, PullStatusBadge } from "../app/components/pull-header.js";
import { Author, ThreadEntry, Verdict } from "../app/components/pull-timeline.js";
import { RepoActions, RepoHeader } from "../app/components/repo-header.js";
import { RunState } from "../app/components/run-ui.js";
import { StatusBadge } from "../app/components/status-badge.js";
import { countOf } from "../app/lib/counts.js";
import { issueStatus } from "../app/lib/issues.js";
import { actorsById, type PullRequest, who, whoActed } from "../app/lib/pulls.js";
import { readRepoHeading } from "../app/lib/repo-heading.server.js";
import type { Entry, Repo } from "../app/lib/types.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";
import { pullRequest, VIEWER } from "./helpers/pulls.js";

const withRouter = (element: React.ReactElement): string => {
  const Stub = createRoutesStub([{ path: "/", Component: () => element }]);
  return renderToString(<Stub initialEntries={["/"]} />);
};

function withoutHidden(html: string): string {
  let shown = "";
  let hiddenDepth = 0;
  for (const part of html.split(/(<[^>]+>)/)) {
    const open = /^<(\w+)[^>]*>$/.test(part) && !part.endsWith("/>");
    const close = part.startsWith("</");
    if (hiddenDepth > 0) {
      if (open) hiddenDepth += 1;
      else if (close) hiddenDepth -= 1;
      if (hiddenDepth === 0) shown += " ";
    } else if (open && part.includes('aria-hidden="true"')) hiddenDepth = 1;
    else shown += part;
  }
  return shown;
}

function textOutsideHiddenWithLabels(html: string): string {
  const shown = withoutHidden(html);
  return shown
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]*aria-label="([^"]*)"[^>]*>/g, " $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("Identity", () => {
  it("names an agent as one in words, its monogram hidden from assistive technology", () => {
    const html = renderToString(<Identity kind="agent" handle="atlas-bot" />);
    expect(html).toContain('data-kind="agent"');
    expect(html).toMatch(/<span class="identity-mark" aria-hidden="true">ab<\/span>/);
    expect(textOutsideHiddenWithLabels(html)).toBe("atlas-bot agent");
  });

  it("names a person by handle only, with uppercase initials", () => {
    const html = renderToString(<Identity kind="human" handle="ada" />);
    expect(html).toContain('data-kind="human"');
    expect(html).toContain(">AD</span>");
    expect(textOutsideHiddenWithLabels(html)).toBe("ada");
    expect(html).not.toContain("identity-tag");
  });

  it("names an organization by handle only, with uppercase initials", () => {
    const html = renderToString(<Identity kind="organization" handle="acme-labs" />);
    expect(html).toContain('data-kind="organization"');
    expect(html).toMatch(/<span class="identity-mark" aria-hidden="true">AL<\/span>/);
    expect(textOutsideHiddenWithLabels(html)).toBe("acme-labs");
    expect(html).not.toContain("identity-tag");
  });

  it("adds nothing for an agent's owner unless the owner is given", () => {
    const html = renderToString(<Identity kind="agent" handle="builder" />);
    expect(html).not.toContain("identity-owner");
    expect(html).not.toContain("visually-hidden");
  });

  it.each([
    ["human", "nabobery", "N"],
    ["organization", "acme", "A"],
  ] as const)("badges an agent acting for a %s, adding no words", (kind, owner, initial) => {
    const html = renderToString(
      <Identity kind="agent" handle="builder" actingFor={{ handle: owner, kind }} />,
    );
    expect(html).toContain(
      `<span class="identity-mark" aria-hidden="true">bu<span class="identity-owner" data-kind="${kind}">${initial}</span></span>`,
    );
    expect(html).not.toContain("visually-hidden");
    expect(textOutsideHiddenWithLabels(html)).toBe("builder agent");
  });

  it("badges no one but an agent", () => {
    const html = renderToString(
      <Identity kind="human" handle="ada" actingFor={{ handle: "acme", kind: "organization" }} />,
    );
    expect(html).not.toContain("identity-owner");
    expect(textOutsideHiddenWithLabels(html)).toBe("ada");
  });

  it.each([
    ["acme", "organization", "AC"],
    ["ingrid-holm", "human", "IH"],
    ["kestrel", "agent", "ke"],
    ["a", "human", "A"],
    ["ci_runner.two", "agent", "cr"],
  ] as const)("takes initials from %s", (handle, kind, initials) => {
    expect(initialsOf(handle, kind)).toBe(initials);
  });
});

describe("StatusBadge", () => {
  it.each([
    ["open", "Open"],
    ["draft", "Draft"],
    ["merged", "Merged"],
    ["closed", "Closed"],
    ["done", "Closed"],
    ["active", "Active"],
    ["inactive", "Disabled"],
    ["cancelled", "Cancelled"],
    ["skipped", "Skipped"],
  ] as const)("shows %s as the word %s, never colour alone", (tone, word) => {
    const html = renderToString(<StatusBadge tone={tone}>{word}</StatusBadge>);
    expect(html).toBe(`<span class="status-badge" data-tone="${tone}">${word}</span>`);
  });

  it("is not a live region, so a page's status messages stay unambiguous", () => {
    expect(renderToString(<StatusBadge tone="open">Open</StatusBadge>)).not.toContain("role=");
  });
});

describe("PullStatusBadge", () => {
  it.each([
    ["an open pull", "open", "Open", { state: "open", merged: false, draft: false }],
    ["a draft", "draft", "Draft", { state: "open", merged: false, draft: true }],
    ["a closed draft", "closed", "Closed", { state: "closed", merged: false, draft: true }],
    ["a merged pull", "merged", "Merged", { state: "closed", merged: true, draft: false }],
  ] as const)("shows %s with tone %s and the word %s", (_name, tone, word, pull) => {
    expect(renderToString(<PullStatusBadge pull={pull} />)).toBe(
      `<span class="status-badge" data-tone="${tone}">${word}</span>`,
    );
  });
});

describe("PullHeader", () => {
  it.each([
    ["the viewer", VIEWER],
    ["someone else", "usr_other"],
  ])("says one author, %s, wants to merge", (_who, author) => {
    const text = textOutsideHiddenWithLabels(
      withRouter(
        <PullHeader
          owner="ada"
          repo="demo"
          pull={
            pullRequest({
              user: { id: author, login: author, type: "user" },
            }) as unknown as PullRequest
          }
          viewer={VIEWER}
          viewerHandle="ada"
          active="conversation"
        />,
      ),
    );
    expect(text).toMatch(/ wants to merge topic into main /);
    expect(text).not.toMatch(/ want to merge /);
  });

  const header = (pull: Record<string, unknown>) =>
    textOutsideHiddenWithLabels(
      withRouter(
        <PullHeader
          owner="ada"
          repo="demo"
          pull={
            pullRequest({
              user: { id: "usr_author", login: "cy", type: "user" },
              ...pull,
            }) as unknown as PullRequest
          }
          viewer={VIEWER}
          viewerHandle="ada"
          active="conversation"
        />,
      ),
    );

  it("names who merged a merged pull request, not its author", () => {
    const text = header({
      state: "closed",
      merged: true,
      merged_by: { id: "usr_merger", login: "bo", type: "user" },
    });
    expect(text).toMatch(/ bo merged topic into main /);
    expect(text).not.toMatch(/ cy /);
    expect(text).not.toMatch(/wants? to merge/);
  });

  it("claims no merger when a merged pull request does not say who merged it", () => {
    const text = header({ state: "closed", merged: true, merged_by: null });
    expect(text).toMatch(/ topic was merged into main /);
    expect(text).not.toMatch(/ cy /);
  });

  it("says the author wanted to merge a pull request closed without merging", () => {
    const text = header({ state: "closed", merged: false });
    expect(text).toMatch(/ cy wanted to merge topic into main /);
  });
});

describe("issueStatus", () => {
  it.each([
    ["an open issue", "open", "Open", { state: "open", state_reason: null }],
    [
      "an issue closed as completed",
      "done",
      "Closed",
      { state: "closed", state_reason: "completed" },
    ],
    [
      "an issue closed as not planned",
      "closed",
      "Closed as not planned",
      { state: "closed", state_reason: "not_planned" },
    ],
    [
      "an issue closed as duplicate",
      "closed",
      "Closed as duplicate",
      { state: "closed", state_reason: "duplicate" },
    ],
    [
      "an open pull",
      "open",
      "Open",
      { state: "open", state_reason: null, pull_request: { merged_at: null } },
    ],
    [
      "a closed pull",
      "closed",
      "Closed",
      { state: "closed", state_reason: null, pull_request: { merged_at: null } },
    ],
    [
      "a merged pull",
      "merged",
      "Merged",
      { state: "closed", state_reason: null, pull_request: { merged_at: 1 } },
    ],
  ] as const)("gives %s the tone %s and the word %s", (_name, tone, label, issue) => {
    expect(issueStatus(issue)).toEqual({ label, tone });
  });
});

describe("Message", () => {
  it.each([
    ["info", "status"],
    ["success", "status"],
    ["warning", "status"],
    ["error", "alert"],
  ] as const)("a %s notice is a %s, its text exactly what it was given", (tone, role) => {
    const html = renderToString(<Message tone={tone}>Grant revoked.</Message>);
    expect(html).toBe(
      `<div class="message" data-tone="${tone}" role="${role}">Grant revoked.</div>`,
    );
  });

  it.each(["info", "success", "warning", "error"] as const)(
    "a standing %s state is not a live region",
    (tone) => {
      expect(
        renderToString(
          <Message tone={tone} announce={false}>
            Clean.
          </Message>,
        ),
      ).toBe(`<div class="message" data-tone="${tone}">Clean.</div>`);
    },
  );
});

describe("Principal", () => {
  it("shows the viewer by handle, as a person, and says it is them", () => {
    const html = renderToString(<Principal actor="usr_ada" viewer="usr_ada" viewerHandle="ada" />);
    expect(html).toContain('data-kind="human"');
    expect(textOutsideHiddenWithLabels(html)).toBe("ada (you)");
  });

  it("says you when the viewer's handle is not known", () => {
    expect(
      textOutsideHiddenWithLabels(renderToString(<Principal actor="usr_a" viewer="usr_a" />)),
    ).toBe("you");
  });

  it("shows anyone else by id only, never an avatar made from the id", () => {
    const html = renderToString(
      <Principal actor="usr_01ABC" viewer="usr_ada" viewerHandle="ada" />,
    );
    expect(html).not.toContain("identity-mark");
    expect(html).toContain('<code class="principal-id" title="usr_01ABC">usr_01ABC</code>');
    expect(textOutsideHiddenWithLabels(html)).toBe("usr_01ABC");
  });

  it("names an agent as one in words", () => {
    const html = renderToString(<Principal actor="agt_01XYZ" viewer={null} agent />);
    expect(textOutsideHiddenWithLabels(html)).toBe("agt_01XYZ agent");
  });

  it("shows a principal the answer names inline by its handle, never its id", () => {
    const html = renderToString(
      <Principal actor={{ id: "usr_01ABC", login: "grace", type: "user" }} viewer="usr_ada" />,
    );
    expect(html).toContain('data-kind="human"');
    expect(html).not.toContain("usr_01ABC");
    expect(textOutsideHiddenWithLabels(html)).toBe("grace");
  });

  it("shows the viewer named inline by the answer's handle, and says it is them", () => {
    const html = renderToString(
      <Principal actor={{ id: "usr_ada", login: "ada", type: "user" }} viewer="usr_ada" />,
    );
    expect(textOutsideHiddenWithLabels(html)).toBe("ada (you)");
  });

  it("shows an agent named inline as an agent", () => {
    const html = renderToString(
      <Principal actor={{ id: "agt_01XYZ", login: "atlas-bot", type: "agent" }} viewer={null} />,
    );
    expect(html).toContain('data-kind="agent"');
    expect(textOutsideHiddenWithLabels(html)).toBe("atlas-bot agent");
  });

  it("says an unavailable principal is unavailable, without its id", () => {
    const html = renderToString(
      <Principal actor={{ id: "usr_01GONE", login: null, type: "unknown" }} viewer="usr_01GONE" />,
    );
    expect(html).not.toContain("usr_01GONE");
    expect(html).not.toContain("identity-mark");
    expect(textOutsideHiddenWithLabels(html)).toBe("unavailable account");
    expect(who({ id: "usr_01GONE", login: null, type: "unknown" }, "usr_01GONE")).toBe(
      "unavailable account",
    );
  });
});

describe("ThreadEntry", () => {
  it("marks an agent's entry, and no one else's", () => {
    const entry = (byAgent = false) =>
      renderToString(
        <ThreadEntry anchor="comment-1" label="Comment" byAgent={byAgent} byline="ada">
          <p>Hello</p>
        </ThreadEntry>,
      );
    expect(entry(true)).toContain('<li id="comment-1" class="thread-entry" data-by="agent">');
    expect(entry()).toContain('<li id="comment-1" class="thread-entry">');
  });
});

describe("Author", () => {
  const ada = { id: "usr_ada", login: "ada", type: "user" } as const;
  const atlas = { id: "agt_atlas", login: "atlas-bot", type: "agent" } as const;
  const scout = { id: "agt_scout", login: "scout-bot", type: "agent" } as const;

  it("names the acting agent first, badged with whom it acted for, then that one in words", () => {
    const html = renderToString(<Author actor={ada} agents={[atlas]} viewer={null} />);
    expect(html).toContain('<span class="identity-owner" data-kind="human">A</span>');
    expect(textOutsideHiddenWithLabels(html)).toBe("atlas-bot agent acting for ada");
    expect(whoActed(ada, [atlas], null)).toBe("atlas-bot acting for ada");
  });

  it("badges the agent with the viewer when the viewer is named by id alone", () => {
    const html = renderToString(
      <Author actor="usr_ada" agents={[atlas]} viewer="usr_ada" viewerHandle="ada" />,
    );
    expect(html).toContain('<span class="identity-owner" data-kind="human">A</span>');
    expect(textOutsideHiddenWithLabels(html)).toBe("atlas-bot agent acting for ada (you)");
  });

  it("follows a chain of agents down to the person", () => {
    const html = renderToString(<Author actor={ada} agents={[scout, atlas]} viewer="usr_ada" />);
    expect(textOutsideHiddenWithLabels(html)).toBe(
      "scout-bot agent acting for atlas-bot agent acting for ada (you)",
    );
    expect(html.match(/identity-owner/g)).toHaveLength(1);
    expect(whoActed(ada, [scout, atlas], "usr_ada")).toBe(
      "scout-bot acting for atlas-bot acting for you",
    );
  });

  it("names a person alone when no agent acted", () => {
    expect(
      textOutsideHiddenWithLabels(renderToString(<Author actor={ada} agents={[]} viewer={null} />)),
    ).toBe("ada");
  });

  it("says an unavailable agent is unavailable, never by its id", () => {
    const gone = { id: "agt_gone", login: null, type: "unknown" } as const;
    const html = renderToString(<Author actor={ada} agents={[gone]} viewer={null} />);
    expect(html).not.toContain("agt_gone");
    expect(textOutsideHiddenWithLabels(html)).toBe("unavailable account acting for ada");
    expect(html).not.toContain("identity-owner");
    expect(who(gone, null)).toBe("unavailable account");
  });
});

describe("actorsById", () => {
  it("keeps an unavailable principal, a named summary of it winning", () => {
    const gone = { id: "usr_d", login: null, type: "unknown" } as const;
    const named = { id: "usr_d", login: "dee", type: "user" } as const;
    expect(actorsById([gone]).get("usr_d")).toEqual(gone);
    expect(actorsById([gone, named]).get("usr_d")).toEqual(named);
    expect(actorsById([named, gone]).get("usr_d")).toEqual(named);
  });
});

describe("Verdict", () => {
  it.each([
    ["APPROVED", "approved", "Approved"],
    ["CHANGES_REQUESTED", "changes_requested", "Changes requested"],
    ["COMMENTED", "commented", "Commented"],
    ["DISMISSED", "dismissed", "Dismissed"],
  ] as const)("shows %s as the words %s, its shape keyed by it", (state, key, words) => {
    expect(renderToString(<Verdict state={state} />)).toBe(
      `<span class="verdict" data-verdict="${key}">${words}</span>`,
    );
  });

  it("is not a status badge, so a page keeps one state badge", () => {
    expect(renderToString(<Verdict state="APPROVED" />)).not.toContain("status-badge");
  });
});

describe("MergeOutcome", () => {
  const base = { ref: "main", sha: "a".repeat(40) } as never;
  it("says where a merged pull request went, without a live region", () => {
    const html = renderToString(
      <MergeOutcome pull={{ merged: true, merge_commit_sha: "c".repeat(40), base }} />,
    );
    expect(textOutsideHiddenWithLabels(html)).toBe("Merge Merged into main as ccccccc .");
    expect(html).not.toContain("role=");
  });

  it("says a closed one was not merged", () => {
    const html = renderToString(
      <MergeOutcome pull={{ merged: false, merge_commit_sha: null, base }} />,
    );
    expect(textOutsideHiddenWithLabels(html)).toBe("Merge Closed without merging.");
  });
});

describe("FilterTabs", () => {
  it("marks the current filter for assistive technology, the others plain links", () => {
    const html = withRouter(
      <FilterTabs
        label="Filter issues by state"
        tabs={[
          { to: "/a/b/issues", name: "Open", current: true },
          { to: "/a/b/issues?state=closed", name: "Closed", current: false },
        ]}
      />,
    );
    expect(html).toContain('<nav aria-label="Filter issues by state" class="filter-tabs">');
    expect(html).toMatch(/<a aria-current="page" href="\/a\/b\/issues"[^>]*>Open<\/a>/);
    expect(html).toMatch(/<a href="\/a\/b\/issues\?state=closed"[^>]*>Closed<\/a>/);
  });
});

describe("Listing", () => {
  const entry = (type: Entry["type"], name: string, mode = "100644"): Entry => ({
    type,
    name,
    path: `docs/${name}`,
    sha: "0".repeat(40),
    mode,
  });
  const html = withRouter(
    <Listing
      owner="ada"
      repo="demo"
      gitRef="main"
      entries={[
        entry("dir", "guides", "040000"),
        entry("file", "README.md"),
        entry("file", "run.sh", "100755"),
        entry("symlink", "latest", "120000"),
        entry("submodule", "vendor", "160000"),
      ]}
    />,
  );
  const rows = html
    .split("<li")
    .slice(1)
    .map((row) => `<li${row}`);

  it("is a labelled list, one row a file, folders first, each row naming its kind", () => {
    expect(html).toMatch(/<ul role="list" class="ruled-list" aria-label="Files">/);
    expect(rows.map(textOutsideHiddenWithLabels)).toEqual([
      "Folder guides/",
      "Submodule vendor",
      "File README.md",
      "File run.sh executable",
      "Symbolic link latest",
    ]);
  });

  it("keeps each group in the order the API gave it", () => {
    const names = (entries: Entry[]) => foldersFirst(entries).map((e) => e.name);
    expect(
      names([
        entry("file", "b.txt"),
        entry("dir", "z", "040000"),
        entry("file", "a.txt"),
        entry("dir", "m", "040000"),
      ]),
    ).toEqual(["z", "m", "b.txt", "a.txt"]);
    expect(names([])).toEqual([]);
  });

  it("keeps each link's name and target", () => {
    expect(rows[0]).toContain('href="/ada/demo/tree/main/docs/guides"');
    expect(rows[1]).not.toContain("href");
    expect(rows[2]).toContain('href="/ada/demo/blob/main/docs/README.md"');
    expect(rows[4]).toContain('href="/ada/demo/blob/main/docs/latest"');
    expect(html).not.toContain("<table");
  });
});

describe("RepoHeader", () => {
  const repo = { owner: "ada", name: "demo", visibility: "private" } as Repo;

  it("titles the repository owner / name, says its visibility and marks the current tab", () => {
    const html = withRouter(<RepoHeader repo={repo} active="pulls" />);
    const heading = /<h1>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? "";
    expect(textOutsideHiddenWithLabels(heading)).toBe("ada / demo");
    expect(html).toContain('<span class="repo-visibility">Private</span>');
    const tabs = /<nav aria-label="Repository"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
    expect(textOutsideHiddenWithLabels(tabs)).toBe(
      "Code Commits Issues Pull requests Actions Releases Watch Agents Settings",
    );
    expect(tabs).toMatch(/<a aria-current="page" href="\/ada\/demo\/pulls"[^>]*>Pull requests/);
    expect(tabs.match(/aria-current/g)).toHaveLength(1);
  });
});

describe("RepoActions", () => {
  const repo = { owner: "ada", name: "demo", stargazers_count: 0, is_template: false };

  it("opens the agent setup, prefilled with this instance's MCP URL and the repository", () => {
    const html = withRouter(
      <RepoActions
        repo={repo}
        viewer={{ id: "usr_ada", handle: "ada" }}
        starred={false}
        signIn="/sign-in"
        origin={ORIGIN}
      />,
    );
    expect(html).toMatch(/<details class="connect-agent-sheet"><summary class="button">/);
    expect(html).toContain(`${ORIGIN}/mcp`);
    expect(html).toContain("<code>ada/demo</code>");
    expect(html).toContain('href="/settings/agents/connect?repository=ada%2Fdemo"');
  });

  it("links a signed-out viewer to the setup guide for the repository", () => {
    const html = withRouter(
      <RepoActions repo={repo} viewer={null} starred={null} signIn="/sign-in" origin={ORIGIN} />,
    );
    expect(html).not.toContain("connect-agent-sheet");
    expect(html).toMatch(
      /<a class="button repo-action" href="\/settings\/agents\/connect\?repository=ada%2Fdemo"[^>]*>[\s\S]*?Connect agent<\/a>/,
    );
  });
});

describe("RepoHeader's owner", () => {
  const owner = (html: string) => /<a class="repo-owner" href="([^"]*)"/.exec(html)?.[1];

  it("links every owner, an organization too, to the home page", () => {
    const org = { owner: "acme", name: "demo", visibility: "public", owner_type: "Organization" };
    expect(owner(withRouter(<RepoHeader repo={org as Repo} active="code" />))).toBe("/");
    const user = { ...org, owner: "ada", owner_type: "User" };
    expect(owner(withRouter(<RepoHeader repo={user as Repo} active="code" />))).toBe("/");
    const unknown = { owner: "ada", name: "demo", visibility: null };
    expect(owner(withRouter(<RepoHeader repo={unknown} active="code" />))).toBe("/");
  });
});

describe("RepoHeader without a visibility", () => {
  it("names the repository and claims no visibility it could not read", () => {
    const html = withRouter(
      <RepoHeader repo={{ owner: "ada", name: "demo", visibility: null }} active="code" />,
    );
    expect(textOutsideHiddenWithLabels(/<h1>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? "")).toBe(
      "ada / demo",
    );
    expect(html).not.toContain("repo-visibility");
  });
});

describe("readRepoHeading", () => {
  const read = (answer: () => Response) =>
    readRepoHeading(
      fakeApi(answer).context,
      new Request(`${ORIGIN}/ada/demo/tree/main`),
      "ada",
      "demo",
    );

  it("takes the repository's own names, visibility and default branch", async () => {
    const repo = { owner: "Ada", name: "Demo", visibility: "internal" };
    expect(await read(() => json({ ...repo, default_branch: "trunk" }))).toEqual({
      ...repo,
      defaultBranch: "trunk",
    });
    expect(await read(() => json(repo))).toEqual({ ...repo, defaultBranch: null });
  });

  it.each([
    ["a refusal", () => json({ code: "not_found" }, 404)],
    ["an answer that is not a repository", () => json({ type: "file", path: "a" })],
    ["an unreadable answer", () => new Response("{", { status: 200 })],
  ])(
    "names the repository as the URL does after %s, and never fails the page",
    async (_, answer) => {
      expect(await read(answer)).toEqual({
        owner: "ada",
        name: "demo",
        visibility: null,
        defaultBranch: null,
      });
    },
  );
});

describe("CodePath", () => {
  const draw = (path: string, gitRef = "topic/next") =>
    withRouter(<CodePath repo={{ owner: "ada", name: "demo" }} gitRef={gitRef} path={path} />);
  const links = (html: string) => [...html.matchAll(/<a href="([^"]*)"[^>]*>/g)].map((m) => m[1]);

  it("links the repository, the ref and each folder, the last part being the page itself", () => {
    const html = draw("src/a b/x%y.ts");
    expect(html).toMatch(/^<nav aria-label="Path" class="code-path"><ol role="list">/);
    expect(links(html)).toEqual([
      "/ada/demo",
      "/ada/demo/tree/topic%2Fnext",
      "/ada/demo/tree/topic%2Fnext/src",
      "/ada/demo/tree/topic%2Fnext/src/a%20b",
    ]);
    expect(html).toContain('<li aria-current="page">x%y.ts</li>');
    expect(textOutsideHiddenWithLabels(html)).toBe("Path demo topic/next src a b x%y.ts");
  });

  it("shows a folder or file named only by whitespace escaped, so its link has a name", () => {
    const html = draw("src/ /\t");
    expect(links(html)).toEqual([
      "/ada/demo",
      "/ada/demo/tree/topic%2Fnext",
      "/ada/demo/tree/topic%2Fnext/src",
      "/ada/demo/tree/topic%2Fnext/src/%20",
    ]);
    expect(html).toContain(
      '<a href="/ada/demo/tree/topic%2Fnext/src/%20" data-discover="true">%20</a>',
    );
    expect(html).toContain('<li aria-current="page">%09</li>');
  });

  it("links only the nearest folders of a deep path, naming the rest once as text", () => {
    const parts = Array.from({ length: 2048 }, (_, at) => String.fromCharCode(97 + (at % 26)));
    const html = draw(parts.join("/"));
    const folders = links(html).slice(2);
    expect(folders).toHaveLength(LINKED_FOLDERS);
    expect(folders.at(-1)).toBe(`/ada/demo/tree/topic%2Fnext/${parts.slice(0, -1).join("/")}`);
    expect(textOutsideHiddenWithLabels(html)).toBe(
      `Path demo topic/next ${parts.slice(0, -1 - LINKED_FOLDERS).join("/")} ${parts.slice(-1 - LINKED_FOLDERS).join(" ")}`,
    );
    expect(html.length).toBeLessThan(60 * 1024);
  });

  it("names the ref as the page at a ref's top folder", () => {
    const html = draw("", "main");
    expect(links(html)).toEqual(["/ada/demo"]);
    expect(html).toContain('<code aria-current="page">main</code>');
  });
});

describe("RunState", () => {
  it.each([
    ["completed", "success", "passed", "Succeeded"],
    ["completed", "failure", "failed", "Failed"],
    ["completed", "timed_out", "failed", "Timed out"],
    ["completed", "cancelled", "cancelled", "Cancelled"],
    ["completed", "skipped", "skipped", "Skipped"],
    ["completed", "neutral", "skipped", "Neutral"],
    ["completed", "action_required", "running", "Waiting for approval"],
    ["completed", null, "inactive", "Completed"],
    ["in_progress", null, "running", "In progress"],
    ["queued", null, "inactive", "Queued"],
    ["pending", null, "inactive", "Waiting"],
  ] as const)("shows %s/%s as a %s badge saying %s", (status, conclusion, tone, word) => {
    expect(renderToString(<RunState status={status} conclusion={conclusion} />)).toBe(
      `<span class="status-badge" data-tone="${tone}">${word}</span>`,
    );
  });
});

describe("countOf", () => {
  it.each([
    [0, "0 files"],
    [1, "1 file"],
    [1204, "1,204 files"],
  ])("says %i as %s", (count, words) => {
    expect(countOf(count, "file", "files")).toBe(words);
  });
});
