import { describe, expect, it } from "vitest";
import { callApi } from "../src/api.ts";
import { checkEmailKey } from "../src/index.ts";

const TARGET = { url: "https://api.fyrden.test", token: "tok-secret" };
const REDIRECTS = [301, 302, 303, 307, 308];

function answering(status: number, location?: string) {
  const sent: { url: string; init: RequestInit | undefined }[] = [];
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), init });
    return new Response(status === 200 ? JSON.stringify({ ok: true }) : null, {
      status,
      headers: location === undefined ? {} : { Location: location },
    });
  }) as typeof fetch;
  return { fetcher, sent };
}

describe("callApi", () => {
  it.each(REDIRECTS)("refuses a %i without following it or repeating the token", async (status) => {
    const { fetcher, sent } = answering(status, "https://elsewhere.test/steal?token=tok-secret");
    const call = callApi(fetcher, TARGET, "POST", "/admin/read-model/pause");
    await expect(call).rejects.toThrow(
      new RegExp(`https://api\\.fyrden\\.test answered ${status}.*https://elsewhere\\.test`),
    );
    await expect(call).rejects.not.toThrow(/tok-secret|steal/);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.init?.redirect).toBe("manual");
  });

  it("does not print a credential the Location's host repeats", async () => {
    const { fetcher } = answering(302, "https://tok-secret.elsewhere.test/");
    const call = callApi(fetcher, { url: TARGET.url, token: "Tok-Secret" }, "GET", "/admin/x");
    await expect(call).rejects.toThrow(/answered 302/);
    await expect(call).rejects.not.toThrow(/tok-secret/i);
    const own = answering(302, "/elsewhere");
    const named = callApi(
      own.fetcher,
      { url: "https://tok-secret.test", token: "Tok-Secret" },
      "GET",
      "/x",
    );
    await expect(named).rejects.toThrow(/answered 302/);
    await expect(named).rejects.not.toThrow(/tok-secret/i);
    const check = checkEmailKey("re_key", answering(307, "https://re_key.elsewhere.test/").fetcher);
    await expect(check).rejects.toThrow(/answered 307/);
    await expect(check).rejects.not.toThrow(/re_key/);
  });

  it("does not print a token sent trimmed of the whitespace around it", async () => {
    for (const token of ["tok-secret ", "\ttok-secret\r\n"]) {
      const call = callApi(
        answering(302, "https://tok-secret.elsewhere.test/").fetcher,
        { url: TARGET.url, token },
        "GET",
        "/admin/x",
      );
      await expect(call).rejects.toThrow(/answered 302/);
      await expect(call).rejects.not.toThrow(/tok-secret/i);
    }
  });

  it("leaves out a whole origin that repeats the token, and keeps the status", async () => {
    const overlapping = callApi(
      answering(302, "https://ababab.elsewhere.test/").fetcher,
      { url: TARGET.url, token: "abab" },
      "GET",
      "/x",
    );
    await expect(overlapping).rejects.toThrow(/answered 302 redirecting to a Location/);
    await expect(overlapping).rejects.not.toThrow(/elsewhere/);
    const numeric = callApi(
      answering(302, "/x").fetcher,
      { url: TARGET.url, token: "302" },
      "GET",
      "/x",
    );
    await expect(numeric).rejects.toThrow(/api\.fyrden\.test answered 302 redirecting to https/);
  });

  it("names a redirect without a Location as such", async () => {
    const { fetcher } = answering(302);
    await expect(callApi(fetcher, TARGET, "GET", "/admin/x")).rejects.toThrow(/302.*no Location/);
  });

  it("still returns a 200's answer", async () => {
    const { fetcher, sent } = answering(200);
    expect(await callApi(fetcher, TARGET, "GET", "/admin/x")).toEqual({ ok: true });
    expect(sent[0]?.init?.redirect).toBe("manual");
  });
});

describe("checkEmailKey", () => {
  it.each(REDIRECTS)("refuses a %i from Resend without following it", async (status) => {
    const { fetcher, sent } = answering(status, "/v2/suppressions?limit=1");
    const check = checkEmailKey("re_secret_key", fetcher);
    await expect(check).rejects.toThrow(
      new RegExp(`https://api\\.resend\\.com answered ${status}.*https://api\\.resend\\.com`),
    );
    await expect(check).rejects.not.toThrow(/re_secret_key/);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.init?.redirect).toBe("manual");
  });

  it("still accepts a key Resend answers 200 for", async () => {
    const { fetcher, sent } = answering(200);
    await checkEmailKey("re_secret_key", fetcher);
    expect(sent[0]?.init?.redirect).toBe("manual");
  });
});
