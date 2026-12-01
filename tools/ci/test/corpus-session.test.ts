import { FyrdenClient } from "@fyrden/sdk";
import { expect, it } from "vitest";
import { mintSession } from "../corpus/session.ts";

const BASE = "https://forge.test/api";

it("gives each case a token an administrator minted for the user, and calls with it", async () => {
  const minted: unknown[] = [];
  const sent: (string | null)[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    sent.push(new Headers(init?.headers).get("Authorization"));
    if (url.pathname === "/api/admin/users/usr_1/tokens") {
      minted.push(JSON.parse(String(init?.body)));
      return Response.json(
        {
          id: `tok_${minted.length}`,
          token: `fyr_case${minted.length}`,
          type: "pat",
          user_id: "usr_1",
          scopes: [],
          expires_at: 0,
        },
        { status: 201 },
      );
    }
    return Response.json({ id: "usr_1", handle: "corpus", type: "user" });
  }) as typeof globalThis.fetch;
  const client = (token: string) => new FyrdenClient({ baseUrl: BASE, token, fetch });
  const admin = client("fyr_admin");

  const first = await mintSession(admin, "usr_1", client);
  const second = await mintSession(admin, "usr_1", client);
  expect(minted).toEqual([
    { type: "pat", scopes: [], expires_in_days: 1 },
    { type: "pat", scopes: [], expires_in_days: 1 },
  ]);
  expect(sent).toEqual(["Bearer fyr_admin", "Bearer fyr_admin"]);
  expect([first.token, second.token]).toEqual(["fyr_case1", "fyr_case2"]);

  await second.api.call("meta.whoami", {});
  expect(sent.at(-1)).toBe("Bearer fyr_case2");
});
