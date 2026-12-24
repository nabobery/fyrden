// Unsent text on the files page is kept by pull request and by who is
// signed in: after the account changes (in another tab), the page never
// shows or sends one account's draft, or its reply's answer, as another's.

import { createContext, type ReactNode, useContext } from "react";
import { renderToString } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { UnplacedLineDrafts } from "../app/components/diff/thread.js";
import { DraftStore, Drafts, draftsFor, useDraft, useScopedKey } from "../app/components/drafts.js";
import { useDrafts } from "../app/components/kept-drafts.js";

const PAGE = "/ada/demo/pull/7";
const REFUSED = {
  side: "RIGHT",
  start: "",
  line: "9",
  head: "a".repeat(40),
  base: "b".repeat(40),
  viewer: "usr_a",
} as const;

function Key({ name }: { name: string }) {
  return <>{useScopedKey(name)}</>;
}

describe("drafts", () => {
  it("are keyed by pull request and viewer, fetchers too", () => {
    const keyAs = (viewer: string | null, page = PAGE) =>
      renderToString(
        <Drafts viewer={viewer} page={page}>
          <Key name="reply:1" />
        </Drafts>,
      );
    const keys = [keyAs("usr_a"), keyAs("usr_b"), keyAs(null), keyAs("usr_a", "/ada/demo/pull/8")];
    expect(new Set(keys).size).toBe(4);
    expect(keyAs("usr_a")).toBe(keys[0]);
  });

  it("are dropped when the viewer changes, and kept while it does not", () => {
    const a = draftsFor(undefined, "usr_a");
    a.store.set("reply:1", "Written as a.");
    expect(draftsFor(a, "usr_a")).toBe(a);
    const b = draftsFor(a, "usr_b");
    expect(b.viewer).toBe("usr_b");
    expect(b.store.get("reply:1")).toBe("");
    expect(draftsFor(b, "usr_a").store.get("reply:1")).toBe("");
  });
});

function Written({ name, text }: { name: string; text: string }) {
  const [, write] = useDraft(name);
  write(text);
  return null;
}

const Routed = createContext<ReactNode>(null);

function RoutedPage() {
  return <>{useContext(Routed)}</>;
}

const RoutedStub = createRoutesStub([{ path: "/", Component: RoutedPage }]);

function routed(page: ReactNode): string {
  return renderToString(
    <Routed.Provider value={page}>
      <RoutedStub initialEntries={["/"]} />
    </Routed.Provider>,
  );
}

describe("line comments kept for files the page no longer shows", () => {
  const drawn = (paths: string[]) =>
    routed(
      <Drafts viewer="usr_a" page={PAGE}>
        <Written name="line-comment:gone.ts" text="About a removed line." />
        <Written name="line-comment:here.ts" text="About a shown line." />
        <Written name="reply:3" text="A reply." />
        <UnplacedLineDrafts paths={paths} />
      </Drafts>,
    );

  it("are shown with their text, apart from the files that are shown", () => {
    const html = drawn(["here.ts"]);
    expect(html).toContain("<code>gone.ts</code> is kept here");
    expect(html).toMatch(/<textarea[^>]*readOnly=""[^>]*>About a removed line\.<\/textarea>/);
    expect(html).not.toContain("About a shown line.");
    expect(html).not.toContain("A reply.");
    expect(html).not.toContain("Discard");
    expect(drawn(["here.ts", "gone.ts"])).not.toContain("is kept here");
  });

  it("take in a comment refused without a script on a file no longer shown", () => {
    const html = routed(
      <Drafts viewer="usr_a" page={PAGE}>
        <UnplacedLineDrafts
          paths={["here.ts"]}
          refused={{ ...REFUSED, path: "gone.ts", body: "Refused.", error: "Line 9 is gone." }}
        />
      </Drafts>,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Line 9 is gone.");
    expect(html).toMatch(/<textarea[^>]*readOnly=""[^>]*>Refused\.<\/textarea>/);
  });

  it("are found by their prefix in the store", () => {
    const store = new DraftStore();
    store.set("s:line-comment:a", "one");
    store.set("s:reply:1", "two");
    store.set("s:line-comment:b", "");
    expect(store.under("s:line-comment:")).toEqual([["s:line-comment:a", "one"]]);
  });
});

function Editor({ write, scope = "usr_a|ada/demo#7" }: { write?: string; scope?: string }) {
  const drafts = useDrafts(scope, undefined, {
    ofDraft: () => "body",
    ofAnswer: () => undefined,
  });
  if (write !== undefined) drafts.write("body", { fields: { body: write } });
  return <>{String(drafts.get("body")?.fields.body ?? "(none)")}</>;
}

describe("an issue page's unsent drafts", () => {
  it("outlive the page that held them in the browser, as when an error page replaced it", () => {
    const global = globalThis as { window?: unknown };
    global.window = {};
    try {
      renderToString(<Editor write="Half written." />);
      expect(renderToString(<Editor />)).toBe("Half written.");
      expect(renderToString(<Editor scope="usr_b|ada/demo#7" />)).toBe("(none)");
    } finally {
      delete global.window;
    }
  });

  it("are never shared between a server's renders", () => {
    renderToString(<Editor write="Mine." scope="usr_c|ada/demo#7" />);
    expect(renderToString(<Editor scope="usr_c|ada/demo#7" />)).toBe("(none)");
  });
});
