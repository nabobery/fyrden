import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { api, user } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";

it("uses a replica-eligible session only for the displayed star count on a read", async () => {
  const name = uniqueId("stars");
  const owner = await user();
  expect((await api("POST", "/user/repos", owner.token, { name })).status).toBe(201);
  const queries: string[] = [];
  function observed(db: D1DatabaseSession, source: string): D1DatabaseSession {
    return new Proxy(db, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            if (sql.includes("FROM stars s JOIN principals")) queries.push(source);
            return target.prepare(sql);
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  const DIRECTORY = new Proxy(env.DIRECTORY, {
    get(target, key) {
      if (key === "withSession")
        return (constraint?: D1SessionConstraint) =>
          observed(target.withSession(constraint), constraint ?? "unconstrained");
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  let starsStartedBeforeDetailsReturned = false;
  const REPO = new Proxy(env.REPO, {
    get(target, key) {
      if (key === "getByName")
        return (id: string) => {
          const stub = target.getByName(id);
          return new Proxy(stub, {
            get(repo, method) {
              if (method === "details")
                return async () => {
                  const details = await repo.details();
                  starsStartedBeforeDetailsReturned = queries.includes("unconstrained");
                  return details;
                };
              return Reflect.get(repo, method);
            },
          });
        };
      return Reflect.get(target, key);
    },
  });
  for (const method of ["GET", "PATCH"]) {
    const ctx = createExecutionContext();
    const res = await createApp().fetch(
      new Request(`${ORIGIN}/api/repos/${owner.handle}/${name}`, {
        method,
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        ...(method === "PATCH" && { body: JSON.stringify({ description: "stars" }) }),
      }),
      { ...env, DIRECTORY, ...(method === "GET" && { REPO }) },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status, await res.text()).toBe(200);
  }
  expect(starsStartedBeforeDetailsReturned).toBe(true);
  expect(queries).toEqual(["unconstrained", "first-primary"]);
});
