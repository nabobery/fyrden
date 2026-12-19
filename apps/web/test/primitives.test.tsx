import { renderToString } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { FilterTabs } from "../app/components/filter-tabs.js";
import { Identity, initialsOf, Principal } from "../app/components/identity.js";
import { Listing } from "../app/components/listing.js";
import { MergeOutcome } from "../app/components/merge-box.js";
import { Message } from "../app/components/message.js";
import { PullStatusBadge } from "../app/components/pull-header.js";
import { Verdict } from "../app/components/pull-timeline.js";
import { RepoHeader } from "../app/components/repo-header.js";
import { StatusBadge } from "../app/components/status-badge.js";
import { issueStatus } from "../app/lib/issues.js";
import type { Entry, Repo } from "../app/lib/types.js";

const withRouter = (element: React.ReactElement): string => {
  const Stub = createRoutesStub([{ path: "/", Component: () => element }]);
  return renderToString(<Stub initialEntries={["/"]} />);
};

function textOutsideHiddenWithLabels(html: string): string {
  const shown = html.replace(/<(\w+)[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/\1>/g, " ");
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

  it.each([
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
    ["success", "status"],
    ["warning", "status"],
    ["error", "alert"],
  ] as const)("a %s notice is a %s, its text exactly what it was given", (tone, role) => {
    const html = renderToString(<Message tone={tone}>Grant revoked.</Message>);
    expect(html).toBe(
      `<div class="message" data-tone="${tone}" role="${role}">Grant revoked.</div>`,
    );
  });

  it.each(["success", "warning", "error"] as const)(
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
    const html = renderToString(<Principal id="usr_ada" viewer="usr_ada" viewerHandle="ada" />);
    expect(html).toContain('data-kind="human"');
    expect(textOutsideHiddenWithLabels(html)).toBe("ada (you)");
  });

  it("says you when the viewer's handle is not known", () => {
    expect(
      textOutsideHiddenWithLabels(renderToString(<Principal id="usr_a" viewer="usr_a" />)),
    ).toBe("you");
  });

  it("shows anyone else by id only, never an avatar made from the id", () => {
    const html = renderToString(<Principal id="usr_01ABC" viewer="usr_ada" viewerHandle="ada" />);
    expect(html).not.toContain("identity-mark");
    expect(html).toContain('<code class="principal-id" title="usr_01ABC">usr_01ABC</code>');
    expect(textOutsideHiddenWithLabels(html)).toBe("usr_01ABC");
  });

  it("names an agent as one in words", () => {
    const html = renderToString(<Principal id="agt_01XYZ" viewer={null} agent />);
    expect(textOutsideHiddenWithLabels(html)).toBe("agt_01XYZ agent");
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

  it("is a labelled list, one row a file, each row naming its kind", () => {
    expect(html).toMatch(/<ul role="list" class="ruled-list" aria-label="Files">/);
    expect(rows.map(textOutsideHiddenWithLabels)).toEqual([
      "Folder guides/",
      "File README.md",
      "File run.sh executable",
      "Symbolic link latest",
      "Submodule vendor",
    ]);
  });

  it("keeps each link's name and target", () => {
    expect(rows[0]).toContain('href="/ada/demo/tree/main/docs/guides"');
    expect(rows[1]).toContain('href="/ada/demo/blob/main/docs/README.md"');
    expect(rows[3]).toContain('href="/ada/demo/blob/main/docs/latest"');
    expect(rows[4]).not.toContain("href");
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
      "Code Commits Issues Pull requests Actions Releases Watch Settings",
    );
    expect(tabs).toMatch(/<a aria-current="page" href="\/ada\/demo\/pulls"[^>]*>Pull requests/);
    expect(tabs.match(/aria-current/g)).toHaveLength(1);
  });
});
