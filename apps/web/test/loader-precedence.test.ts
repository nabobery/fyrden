import { expect, it } from "vitest";
import { loader as commits } from "../app/routes/repo.commits.js";
import { loader as home } from "../app/routes/repo.js";
import { loader as files } from "../app/routes/repo.pull.files.js";
import { loader as settings } from "../app/routes/repo.settings.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";

it.each([
  ["home", home],
  ["commits", commits],
  ["files", files],
  ["settings", settings],
] as const)(
  "keeps the primary sign-in redirect when a secondary %s request rejects",
  async (_, loader) => {
    const { context, calls } = fakeApi((request) => {
      const primary = loader === files ? "/api/repos/ada/demo/pulls/7" : "/api/repos/ada/demo";
      if (new URL(request.url).pathname === primary) return json({}, 401);
      throw new Error("Secondary read failed");
    });
    await expect(
      loader({
        context,
        request: new Request(`${ORIGIN}/ada/demo`),
        params: { owner: "ada", repo: "demo", number: "7" },
      } as never),
    ).rejects.toMatchObject({ status: 302 });
    expect(calls.length).toBeGreaterThan(1);
  },
);
