import { createMemoryRouter, type LoaderFunctionArgs, matchRoutes } from "react-router";
import { expect, it } from "vitest";
import * as issues from "../app/routes/repo.issues.js";
import * as repository from "../app/routes/repo.layout.js";
import * as owners from "../app/routes/repo.pull.code-owners.js";
import * as pull from "../app/routes/repo.pull.layout.js";
import * as reviewers from "../app/routes/repo.pull.reviewers.js";
import * as pulls from "../app/routes/repo.pulls.js";
import routes from "../app/routes.js";
import { fakeApi, json } from "./helpers/context.js";
import { pullRequest, repo } from "./helpers/pulls.js";

function tabs() {
  let denied = false;
  const { context, calls } = fakeApi((request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/code-owners")) return denied ? json({}, 401) : json({});
    if (denied) return json({ code: "repo_not_found" }, 404);
    if (path.endsWith("/issues")) return json({ issues: [], next_cursor: null });
    if (path.endsWith("/pulls")) return json({ pull_requests: [], next_cursor: null });
    if (path.endsWith("/requested_reviewers")) return json({ users: [], teams: [] });
    if (path.includes("/pulls/"))
      return json(pullRequest({ number: Number(path.split("/").at(-1)) }));
    const [, , , owner, name] = path.split("/");
    return json({ ...repo, owner, name, visibility: "public" });
  });
  const run = (loader: (args: never) => unknown) => (args: LoaderFunctionArgs) =>
    loader({ ...args, context } as never);
  const router = createMemoryRouter([
    { path: "/" },
    {
      id: "repo",
      loader: run(repository.loader),
      shouldRevalidate: repository.shouldRevalidate,
      children: [
        { path: ":owner/:repo/issues", loader: run(issues.loader), action: () => null },
        { path: ":owner/:repo/pulls", loader: run(pulls.loader) },
      ],
    },
    {
      id: "pull",
      loader: run(pull.loader),
      shouldRevalidate: pull.shouldRevalidate,
      children: [
        { path: ":owner/:repo/pull/:number/reviewers", loader: run(reviewers.loader) },
        { path: ":owner/:repo/pull/:number/code-owners", loader: run(owners.loader) },
      ],
    },
  ]);
  return {
    router,
    deny: () => {
      denied = true;
    },
    paths: () => calls.map((call) => new URL(call.url).pathname),
  };
}

it("reuses the repository heading across list tabs and filters, reloading after a post, explicit reload or repository switch", async () => {
  const { router, paths } = tabs();
  await router.navigate("/ada/demo/issues");
  await router.navigate("/ada/demo/pulls?state=closed");
  await router.navigate("/ada/demo/issues?state=all");
  expect(router.state.errors).toBeNull();
  expect(paths()).toEqual([
    "/api/repos/ada/demo",
    "/api/repos/ada/demo/issues",
    "/api/repos/ada/demo/pulls",
    "/api/repos/ada/demo/issues",
  ]);
  await router.navigate("/ada/demo/issues?index", { formMethod: "post", formData: new FormData() });
  expect(router.state.errors).toBeNull();
  expect(paths().filter((p) => p === "/api/repos/ada/demo")).toHaveLength(2);
  await router.revalidate();
  expect(paths().filter((p) => p === "/api/repos/ada/demo")).toHaveLength(3);
  await router.navigate("/ada/other/issues");
  expect(router.state.loaderData.repo).toEqual({
    owner: "ada",
    name: "other",
    visibility: "public",
  });
  await router.navigate("/bob/other/pulls");
  expect(router.state.loaderData.repo).toMatchObject({ owner: "bob", name: "other" });
  router.dispose();
});

it("shares a pull only within its panels and checks access again when code owners are refused", async () => {
  const { router, paths, deny } = tabs();
  await router.navigate("/ada/demo/pull/7/reviewers");
  await router.navigate("/ada/demo/pull/7/code-owners");
  expect(router.state.errors).toBeNull();
  expect(paths().filter((p) => p === "/api/repos/ada/demo/pulls/7")).toHaveLength(1);
  await router.navigate("/ada/demo/pull/8/reviewers");
  expect(router.state.loaderData.pull).toMatchObject({ number: 8 });
  deny();
  await router.navigate("/ada/demo/pull/8/code-owners");
  expect(paths().at(-1)).toBe("/api/repos/ada/demo/pulls/8");
  expect(router.state.location.pathname).toBe("/auth/sign-in");
  router.dispose();
});

it("respects a failed action's revalidation decision on the same tab", () => {
  const url = new URL("https://fyrden.test/ada/demo/issues");
  const params = { owner: "ada", repo: "demo" };
  expect(
    repository.shouldRevalidate({
      currentParams: params,
      nextParams: params,
      currentUrl: url,
      nextUrl: url,
      formMethod: "POST",
      actionStatus: 422,
      defaultShouldRevalidate: false,
    }),
  ).toBe(false);
});

it("nests only the intended tabs and leaves resources and edit targets flat", () => {
  for (const [path, files] of [
    ["issues", ["repo.layout.tsx", "repo.issues.tsx"]],
    ["pulls", ["repo.layout.tsx", "repo.pulls.tsx"]],
    ["pull/7/reviewers", ["repo.pull.layout.tsx", "repo.pull.reviewers.tsx"]],
    ["pull/7/code-owners", ["repo.pull.layout.tsx", "repo.pull.code-owners.tsx"]],
    ["raw/main/a", ["repo.raw.ts"]],
    ["paths", ["repo.paths.ts"]],
    ["pull/7/files/patches", ["repo.pull.patches.ts"]],
    ["edit/main/file", ["repo.edit.tsx"]],
    ["", ["repo.tsx"]],
    ["pull/7", ["repo.pull.tsx"]],
  ] as const) {
    const matches = matchRoutes(routes as never, `/ada/demo/${path}`);
    expect(
      matches?.map(({ route }) => (route as { file: string }).file),
      path,
    ).toEqual(files.map((f) => `routes/${f}`));
  }
});
