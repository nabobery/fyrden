// Both Workers under one wrangler dev (the real service binding), a first
// user made through bootstrap, and a browser page (Chromium unless asked) signed in as that user:
// what a browser test of the web UI starts from. Needs `pnpm --filter
// @fyrden/web build` first (turbo does it).
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { uniqueId } from "@fyrden/testing";
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  chromium,
  firefox,
  type Locator,
  type Page,
  type Response as PageResponse,
  expect as playwrightExpect,
  type Route,
  webkit,
} from "@playwright/test";
import { expect } from "vitest";
import { FJORD } from "../../../apps/web/app/lib/fjord.js";
import { auxiliaryApiConfig } from "./auxiliary-api-config.js";
import { startWranglerDev, type WranglerDev } from "./wrangler-dev.js";

/**
 * Playwright's `expect` with a 20 s timeout instead of its 5 s default (verified:
 * https://playwright.dev/docs/test-assertions): an action's answer and the revalidation after
 * it make several RPC round trips through both Workers, and a parallel run stretches them
 * (unverified how far).
 */
export const see = playwrightExpect.configure({ timeout: 20_000 });

const root = resolve(import.meta.dirname, "../../..");
const apiConfig = join(root, "apps/api/wrangler.jsonc");
const webConfig = join(root, "apps/web/build/server/wrangler.json");
const runSeamConfig = join(import.meta.dirname, "fixtures/run-seam/wrangler.web.jsonc");
const wranglerBin = join(
  dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),
  "bin",
  "wrangler.js",
);

export interface WebStack {
  /**
   * `http://localhost:<port>`: a secure context, so Chromium and Firefox keep the `__Host-`
   * cookie; WebKit does not (see `keepSetCookies`).
   */
  readonly origin: string;
  readonly port: number;
  readonly token: string;
  readonly handle: string;
  readonly page: Page;
  /** A scratch directory, removed by `stop`. */
  readonly scratch: string;
  /** The key unsubscribe links are signed with (base64url), to make one as an email would. */
  readonly emailKey: string;
  readonly browser: BrowserName;
  /**
   * What the browser refused under the pages' Content Security Policy, on any page of the
   * stack's own context or of one `open` made, as each engine reports it in the console.
   */
  readonly refused: string[];
  /**
   * Each error thrown on `page` and not caught, and each crash of it, from its first load (sign-in
   * included).
   */
  readonly errors: string[];
  /** A REST call as `token` (the first user's by default) that must succeed: its JSON answer. */
  rest<T>(method: string, path: string, body?: unknown, token?: string): Promise<T>;
  /** A page of a new browser context signed in with `token` through the sign-in page. */
  signedIn(token: string): Promise<{ page: Page; close(): Promise<void> }>;
  /**
   * A page of a new browser context with `options`, its refusals recorded in its own
   * `refused` and in the stack's; signed in with `token` through the sign-in page when given.
   */
  open(
    options?: BrowserContextOptions,
    token?: string,
  ): Promise<{ page: Page; refused: string[]; close(): Promise<void> }>;
  /** Runs `use` on a page of the first user's session with no JavaScript. */
  withoutScript<T>(use: (plain: Page) => Promise<T>): Promise<T>;
  /**
   * Stock git with no user or system config, never prompting, `input` on its stdin and `env`
   * over its environment: its output, or a failure with the token of a remote's URL redacted.
   */
  git(
    args: readonly string[],
    cwd: string,
    input?: string,
    env?: Readonly<Record<string, string>>,
  ): Promise<string>;
  output(): string;
  /**
   * The lines the Workers wrote after `from` (an offset into `output()`),
   * without wrangler dev's own access log (`[wrangler:info]`), which echoes
   * request URLs and is not Worker output.
   */
  workerLines(from?: number): string[];
  /**
   * Resolves when a Worker line written after `from` matches: as the output
   * arrives, not by polling. Rejects after `deadlineMs` without one. With
   * `accessLog`, wrangler dev's access log lines count too: a request it
   * answered, which the browser may not report (one sent by a page as it unloads).
   */
  waitForLine(
    match: RegExp,
    from: number,
    deadlineMs?: number,
    options?: { accessLog?: boolean },
  ): Promise<void>;
  stop(): Promise<void>;
}

function wrangler(args: string[], cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [wranglerBin, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" },
    });
    let text = "";
    child.stdout.on("data", (d: Buffer) => {
      text += d;
    });
    child.stderr.on("data", (d: Buffer) => {
      text += d;
    });
    child.on("error", fail);
    child.on("close", (code) => done({ code, output: text }));
  });
}

const isWebKit = (page: Page) => page.context().browser()?.browserType().name() === "webkit";

const COOKIE_PAIR = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)=([^;]*)(.*)$/;

interface Carried {
  readonly cookies: Map<string, string>;
  readonly failures: string[];
}

/** By context: the cookies `keepSetCookies` could not leave to the browser, sent by `carry`. */
const carried = new WeakMap<BrowserContext, Carried>();

/**
 * The requests `context`'s carried cookies could not be sent with, each as its method, path
 * and what went wrong (a status or an error's name, never its message, which can hold the
 * cookie): aborted, so a test sees them here rather than as a hang.
 */
export function carryFailures(context: BrowserContext): readonly string[] {
  return carried.get(context)?.failures ?? [];
}

const CONDITIONAL = new Set(["if-none-match", "if-modified-since"]);

/**
 * While any cookie is carried, sends each GET and HEAD of `context` to `origin` through
 * Playwright rather than the browser's network stack, with the browser's own cookies and the
 * carried ones: WebKit on Linux drops a `Cookie` header given in `extraHTTPHeaders` or to
 * `route.continue` (measured in mcr.microsoft.com/playwright:v1.66.0-noble). Playwright
 * cannot fulfil a WebKit request with any 3xx answer, 304 included (playwright-core 1.66.0's
 * WebKit `fulfill`), so the request is sent without its conditional headers, and other
 * methods, whose answers are often redirects, go out from the browser without the carried
 * cookies. A GET answered with a redirect is aborted and recorded in `carryFailures`.
 */
async function carry(context: BrowserContext, origin: string): Promise<Map<string, string>> {
  const known = carried.get(context);
  if (known !== undefined) return known.cookies;
  const cookies = new Map<string, string>();
  const failures: string[] = [];
  carried.set(context, { cookies, failures });
  let closed = false;
  context.on("close", () => {
    closed = true;
  });
  await context.route(`${origin}/**`, async (route) => {
    const request = route.request();
    if (cookies.size === 0 || !["GET", "HEAD"].includes(request.method())) return route.fallback();
    const sent = `${request.method()} ${new URL(request.url()).pathname}`;
    const gone = () => {
      if (closed) return true;
      try {
        return request.frame().page().isClosed();
      } catch {
        return false;
      }
    };
    try {
      const cookie = [
        ...(await context.cookies(request.url())).map((c) => `${c.name}=${c.value}`),
        ...[...cookies].map(([name, value]) => `${name}=${value}`),
      ].join("; ");
      const headers = Object.fromEntries(
        Object.entries(request.headers()).filter(([name]) => !CONDITIONAL.has(name)),
      );
      const response = await route.fetch({ headers: { ...headers, cookie }, maxRedirects: 0 });
      if (response.status() >= 300 && response.status() < 400) {
        failures.push(`${sent}: answered ${response.status()}`);
        await route.abort();
        return;
      }
      await route.fulfill({ response });
    } catch (error) {
      if (gone()) return;
      failures.push(`${sent}: ${error instanceof Error ? error.name : typeof error}`);
      await route.abort().catch(() => undefined);
    }
  });
  return cookies;
}

/**
 * WebKit keeps no `Secure` cookie set over `http://localhost` (measured: Playwright 1.66.0's
 * WebKit 27.2), so on WebKit the cookies `answer` set or removed are applied to the context as
 * a browser would over HTTPS. On Linux the context holds no `__Host-` cookie added so, with
 * `Secure` or without, and sends none marked `Secure` over http (measured: the same WebKit in
 * mcr.microsoft.com/playwright:v1.66.0-noble), so `carry` sends each cookie the context does
 * not hold. Elsewhere it does nothing.
 */
async function keepSetCookies(page: Page, answer: PageResponse): Promise<void> {
  if (!isWebKit(page)) return;
  const context = page.context();
  const url = new URL(answer.url()).origin;
  const lines = (await answer.headersArray())
    .filter((header) => header.name.toLowerCase() === "set-cookie")
    .flatMap((header) => header.value.split("\n"));
  for (const line of lines) {
    const [, name, value, attributes] = COOKIE_PAIR.exec(line.trim()) ?? [];
    if (name === undefined || value === undefined) continue;
    if (/;\s*max-age=0\b/i.test(attributes ?? "")) {
      await context.clearCookies({ name });
      carried.get(context)?.cookies.delete(name);
      continue;
    }
    await context.addCookies([
      {
        name,
        value,
        url,
        httpOnly: /;\s*httponly\b/i.test(attributes ?? ""),
        sameSite: /;\s*samesite=strict\b/i.test(attributes ?? "")
          ? "Strict"
          : /;\s*samesite=none\b/i.test(attributes ?? "")
            ? "None"
            : "Lax",
      },
    ]);
    const held = (await context.cookies(url)).some((cookie) => cookie.name === name);
    if (held) carried.get(context)?.cookies.delete(name);
    else (await carry(context, url)).set(name, value);
  }
}

async function signIn(page: Page, origin: string, token: string): Promise<void> {
  await page.goto(`${origin}/auth/sign-in?return_to=%2F`);
  await page.getByLabel(/personal access token/i).fill(token);
  const answered = isWebKit(page)
    ? page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/auth/token" && r.request().method() === "POST",
      )
    : undefined;
  answered?.catch(() => undefined);
  await page.getByRole("button", { name: "Sign in with the token" }).click();
  if (answered !== undefined) await keepSetCookies(page, await answered);
  await page.getByRole("button", { name: "Not now" }).click();
  await see(page).toHaveURL(`${origin}/`);
}

async function rest<T>(
  origin: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${origin}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined && {
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.ok, `${method} ${path}: ${text}`).toBe(true);
  return (text ? JSON.parse(text) : undefined) as T;
}

function git(
  scratch: string,
  args: readonly string[],
  cwd: string,
  input?: string,
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn("git", args, {
      cwd,
      env: {
        ...process.env,
        HOME: join(scratch, "home"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: join(scratch, "home/.gitconfig"),
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "Fyrden E2E",
        GIT_AUTHOR_EMAIL: "e2e@fyrden.invalid",
        GIT_COMMITTER_NAME: "Fyrden E2E",
        GIT_COMMITTER_EMAIL: "e2e@fyrden.invalid",
        ...env,
      },
    });
    let out = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (d: Buffer) => {
        out += d;
      });
    child.on("error", fail);
    child.on("close", (code) =>
      code === 0
        ? done(out)
        : fail(new Error(`git ${args[0]}: ${out.replace(/\/\/[^/@\s]*@/g, "//***@")}`)),
    );
    child.stdin.end(input);
  });
}

export type BrowserName = "chromium" | "firefox" | "webkit";

const ENGINES = { chromium, firefox, webkit } as const;

/**
 * Chromium and WebKit say "Content Security Policy", Firefox "Content-Security-Policy"
 * (measured: Playwright 1.66.0's Chromium 160, Firefox 162 and WebKit 27.2).
 */
const POLICY_IN_CONSOLE = /Content[- ]Security[- ]Policy/;

/**
 * Firefox reports its own modules' refusals (its favicon loader's, say) from `resource:` URLs
 * (measured: Playwright 1.66.0's Firefox 162).
 */
const FROM_FIREFOX_ITSELF = /\{file: "resource:/;

function recordRefusals(context: BrowserContext, ...into: string[][]): void {
  const firefox = context.browser()?.browserType().name() === "firefox";
  context.on("console", (message) => {
    const text = message.text();
    if (POLICY_IN_CONSOLE.test(text) && !(firefox && FROM_FIREFOX_ITSELF.test(text)))
      for (const refused of into) refused.push(text);
  });
}

export interface WebStackOptions {
  /** Sign the user in through the sign-in page before returning (default true). */
  readonly signIn?: boolean;
  readonly browser?: BrowserName;
  /** Granted to the stack's own context. */
  readonly permissions?: string[];
  /** fyrden-api's variables (`FYRDEN_LIVE`, say), set in a copy of its configuration. */
  readonly vars?: Readonly<Record<string, string>>;
  /** fyrden-api's rate limit bindings raised or lowered by name, set in a copy of its configuration. */
  readonly rateLimits?: Readonly<Record<string, number>>;
  /**
   * Serve the port through the run seam (`fixtures/run-seam/wrangler.web.jsonc`): pages
   * still come from fyrden-web over its real binding, and `/__runs/*` plays the runner.
   */
  readonly runSeam?: boolean;
}

/**
 * Starts both Workers on fresh local state, makes `handle` the first user,
 * and opens a browser page (signed in unless asked not to). A start that
 * fails part way stops what it started and removes its scratch directory.
 */
export async function startWebStack(
  handle: string,
  options: WebStackOptions = {},
): Promise<WebStack> {
  const scratch = await mkdtemp(join(tmpdir(), "fyrden-web-stack-"));
  let output = "";
  const waiters = new Set<() => void>();
  const workerLines = (from = 0) =>
    output
      .slice(from)
      .split("\n")
      .filter((line) => !line.startsWith("[wrangler:info]"));
  const waitForLine = (
    match: RegExp,
    from: number,
    deadlineMs = 15_000,
    options: { accessLog?: boolean } = {},
  ) =>
    new Promise<void>((done, fail) => {
      const lines = () => (options.accessLog ? output.slice(from).split("\n") : workerLines(from));
      // biome-ignore lint/style/noRestrictedGlobals: a deadline for failing, not a wait: the line itself resolves the promise.
      const deadline = setTimeout(() => {
        waiters.delete(check);
        fail(new Error(`no Worker log line matched ${match}`));
      }, deadlineMs);
      const check = () => {
        if (!lines().some((line) => match.test(line))) return;
        waiters.delete(check);
        clearTimeout(deadline);
        done();
      };
      waiters.add(check);
      check();
    });
  let server: WranglerDev | undefined;
  let browser: Browser | undefined;
  const stop = async () => {
    try {
      await browser?.close().catch(() => undefined);
      await server?.stop();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
  try {
    const persist = join(scratch, "state");
    const envFile = join(scratch, "test.env");
    const bootstrapSecret = `web-${crypto.randomUUID()}`;
    const signingSeed = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
    const emailKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const ciSecretsKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
    const webhooksKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
    await writeFile(
      envFile,
      `BOOTSTRAP_SECRET=${bootstrapSecret}\nSIGNING_KEY=${signingSeed}\nEMAIL_KEY=${emailKey}\nCI_SECRETS_KEY=${ciSecretsKey}\nWEBHOOKS_KEY=${webhooksKey}\n`,
    );
    const config = await auxiliaryApiConfig(apiConfig, join(scratch, "api"), envFile, {
      ...(options.vars && { vars: options.vars }),
      ...(options.rateLimits && { rateLimits: options.rateLimits }),
    });
    for (const db of ["DIRECTORY", "ORG_READ"]) {
      const migrated = await wrangler(
        ["d1", "migrations", "apply", db, "--local", "--persist-to", persist, "-c", apiConfig],
        join(root, "apps/api"),
      );
      expect(migrated.code, migrated.output).toBe(0);
    }
    server = await startWranglerDev({
      args: [
        ...(options.runSeam ? ["-c", runSeamConfig] : []),
        "-c",
        webConfig,
        "-c",
        config,
        "--persist-to",
        persist,
        "--env-file",
        envFile,
      ],
      cwd: join(root, "apps/web"),
      onOutput: (text) => {
        output += text;
        for (const check of waiters) check();
      },
    });
    const origin = `http://localhost:${server.port}`;
    const boot = await fetch(`${origin}/v0/admin/bootstrap`, {
      method: "POST",
      headers: { "X-Fyrden-Bootstrap-Secret": bootstrapSecret, "Content-Type": "application/json" },
      body: JSON.stringify({ handle }),
    });
    expect(boot.status, await boot.clone().text()).toBe(201);
    const token = ((await boot.json()) as { token: string }).token;
    const browserName = options.browser ?? "chromium";
    browser = await ENGINES[browserName].launch();
    const refused: string[] = [];
    const context = await browser.newContext(
      options.permissions ? { permissions: options.permissions } : {},
    );
    recordRefusals(context, refused);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) =>
      errors.push(`${page.url()}: ${error.message}\n${error.stack ?? ""}`),
    );
    page.on("crash", () => errors.push(`${page.url()}: the page crashed`));
    if (options.signIn !== false) await signIn(page, origin, token);
    const launched = browser;
    return {
      origin,
      port: server.port,
      token,
      handle,
      page,
      scratch,
      emailKey,
      browser: browserName,
      refused,
      errors,
      rest: (method, path, body, as = token) => rest(origin, as, method, path, body),
      async signedIn(theirs) {
        const context = await launched.newContext();
        const tab = await context.newPage();
        await signIn(tab, origin, theirs);
        return { page: tab, close: () => context.close() };
      },
      async open(contextOptions = {}, as) {
        const opened = await launched.newContext(contextOptions);
        try {
          const own: string[] = [];
          recordRefusals(opened, refused, own);
          const tab = await opened.newPage();
          if (as !== undefined) await signIn(tab, origin, as);
          return { page: tab, refused: own, close: () => opened.close() };
        } catch (error) {
          await opened.close();
          throw error;
        }
      },
      async withoutScript(use) {
        const context = await launched.newContext({
          javaScriptEnabled: false,
          storageState: await page.context().storageState(),
        });
        try {
          const session = carried.get(page.context())?.cookies;
          if (session !== undefined && session.size > 0) {
            const into = await carry(context, origin);
            for (const [name, value] of session) into.set(name, value);
          }
          return await use(await context.newPage());
        } finally {
          await context.close();
        }
      },
      git: (args, cwd, input, env) => git(scratch, args, cwd, input, env),
      output: () => output,
      workerLines,
      waitForLine,
      stop,
    };
  } catch (error) {
    await stop();
    throw new Error(`The web stack did not start:\n${output}`, { cause: error });
  }
}

/**
 * Opens `url` and waits until the page's scripts have taken it over
 * (`html[data-hydrated]`, set once React has hydrated it): before that a
 * form posts as a plain HTML form (a whole new page), and a test that
 * acts at once on a slow machine would test that instead. Returns the navigation's answer.
 */
export async function visit(page: Page, url: string): Promise<PageResponse | null> {
  const answer = await page.goto(url);
  await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
  return answer;
}

/** Loads the page again, waiting as `visit` does. */
export async function reload(page: Page): Promise<void> {
  await page.reload();
  await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
}

type RoutePattern = string | RegExp;
type RouteHandler = (route: Route) => unknown;

const intercepted = new WeakSet<Page>();
const everyRequest = () => true;

/**
 * Leaves a route on `page` that passes every request on, so the routes these helpers take off
 * are never its last. Taking off a page's last route turns the browser's interception off, and
 * Chromium 153 (Playwright 1.63.0's) drops a request it has intercepted but not reported yet
 * when that happens: never sent, answered or failed (measured; `Detach` and
 * `CompleteNotifyingClient` in its devtools_url_loader_interceptor.cc). That can be a request
 * just let go or the page's revalidation after it. Its matcher is this module's own, so no
 * caller's `unroute` takes it off. A routed page bypasses the HTTP cache (verified:
 * https://playwright.dev/docs/api/class-page#page-route), so only a page a test routes gets it.
 */
async function keepIntercepting(page: Page): Promise<void> {
  if (intercepted.has(page)) return;
  intercepted.add(page);
  await page.route(everyRequest, (route) => route.fallback());
}

/**
 * Routes `url` on `page` to `handler`; take it off with `unroute`. A page routed here is never
 * given to `page.unrouteAll`, which would take the route `unroute` relies on off too.
 */
export async function route(page: Page, url: RoutePattern, handler: RouteHandler): Promise<void> {
  await keepIntercepting(page);
  await page.route(url, handler);
}

/**
 * Takes `handler` (every handler of `url` without one) off `page`, leaving in place the route
 * `route` keeps on every page it routes.
 */
export async function unroute(
  page: Page,
  url: RoutePattern,
  handler?: RouteHandler,
): Promise<void> {
  await page.unroute(url, handler);
}

/** Runs `use` with `url` on `page` routed to `handler`, taking the route off after. */
export async function withRoute<T>(
  page: Page,
  url: RoutePattern,
  handler: RouteHandler,
  use: () => Promise<T>,
): Promise<T> {
  await route(page, url, handler);
  try {
    return await use();
  } finally {
    await unroute(page, url, handler);
  }
}

export interface HeldRoute {
  /** Settles once the first request `url` matches is being held. */
  readonly arrived: Promise<void>;
  /**
   * Tells every held request's handler to let it through and takes the route off; a handler
   * may still be passing its request on when this resolves.
   */
  release(): Promise<void>;
  /** As `release`, failing the held requests instead. */
  abort(): Promise<void>;
}

export async function holdRoute(page: Page, url: RoutePattern): Promise<HeldRoute> {
  const outcome = Promise.withResolvers<"continue" | "abort">();
  const arrived = Promise.withResolvers<void>();
  const handler = async (held: Route) => {
    arrived.resolve();
    const how = await outcome.promise;
    // Left while it was held, the browser may have given up on it.
    await (how === "abort" ? held.abort() : held.continue()).catch(() => undefined);
  };
  await route(page, url, handler);
  const end = (how: "continue" | "abort") => async () => {
    outcome.resolve(how);
    await unroute(page, url, handler);
  };
  return { arrived: arrived.promise, release: end("continue"), abort: end("abort") };
}

/** What `scope` says in its status messages, without the live-updates note any page may show. */
export function statusOf(scope: Page | Locator): Locator {
  return scope.getByRole("status").filter({ hasNotText: /^Live updates are / });
}

/** A value shown once (`pre.secret`), as measured in the page: never its text. */
export type ShownSecret = {
  shaped: boolean;
  visible: boolean;
  /** The element's viewport `IntersectionObserver.intersectionRatio` (0 to 1). */
  inView: number;
  /** SHA-256 of its text, to tell one value from another. */
  digest: string;
};

/**
 * Each value shown once under `scope`, whether its text matches `shape`, measured in the page
 * so that a failed assertion's message and call log cannot hold the value.
 */
export function shownSecrets(scope: Page | Locator, shape: RegExp): Promise<ShownSecret[]> {
  return scope.locator("pre.secret").evaluateAll(
    (shown, [source, flags]) => {
      const { IntersectionObserver, getComputedStyle } = globalThis as unknown as {
        IntersectionObserver: new (
          report: (entries: { intersectionRatio: number }[]) => void,
        ) => { observe(element: unknown): void; disconnect(): void };
        getComputedStyle(element: unknown): { visibility: string };
      };
      return Promise.all(
        shown.map(async (secret) => {
          const text = secret.textContent ?? "";
          const inView = await new Promise<number>((resolve) => {
            const observer = new IntersectionObserver((entries) => {
              observer.disconnect();
              resolve(entries[0]?.intersectionRatio ?? 0);
            });
            observer.observe(secret);
          });
          const box = secret.getBoundingClientRect();
          const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
          return {
            shaped: new RegExp(source, flags).test(text),
            visible:
              box.width > 0 && box.height > 0 && getComputedStyle(secret).visibility === "visible",
            inView,
            digest: Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join(
              "",
            ),
          };
        }),
      );
    },
    [shape.source, shape.flags] as const,
  );
}

/**
 * Whether `secret.inView` is positive and above `ratio - 1e-9`.
 * Checked in `playwright-core` 1.66.0 `lib/coreBundle.js` (`to.be.in.viewport`); `shownSecrets`
 * omits Playwright's no-op `requestAnimationFrame`.
 */
export function inViewport(secret: ShownSecret, ratio = 0): boolean {
  return secret.inView > 0 && secret.inView > ratio - 1e-9;
}

export const LAYOUT_LABELS = ["layout", "needs review", `unbroken${"labelname".repeat(4)}end`];

/** Label chips in `row` that touch the one before them or leave the row, by name. */
export function crowdedLabelChips(row: Locator): Promise<string[]> {
  return row.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const chips = [...element.querySelectorAll(".label-chip")];
    return chips.flatMap((chip, i) => {
      const box = chip.getBoundingClientRect();
      const name = chip.textContent ?? "";
      const before = chips[i - 1]?.getBoundingClientRect();
      const sameLine = before !== undefined && box.top < before.bottom && before.top < box.bottom;
      const touching =
        before !== undefined &&
        (sameLine ? box.left - before.right < 3 : box.top - before.bottom < 3);
      return [
        ...(touching ? [`${name} touches the chip before it`] : []),
        ...(box.left < bounds.left || box.right > bounds.right ? [`${name} leaves its row`] : []),
      ];
    });
  });
}

/**
 * Ways the comment composer's action buttons break reading order: Tab must reach them in the
 * order they are drawn (top to bottom, then left to right), "Comment" first, within the window,
 * the group meeting its row's `edge`.
 */
export async function composerActionsOutOfOrder(
  page: Page,
  edge: "left" | "right",
): Promise<string[]> {
  const actions = page
    .locator(".composer-actions")
    .filter({ has: page.getByRole("button", { name: "Comment", exact: true }) });
  const buttons = actions.locator(":scope > button");
  const count = await buttons.count();
  if (count < 2) return [`${count} action buttons, not "Comment" and a state button`];
  const problems: string[] = [];
  await buttons.first().focus();
  for (let i = 1; i < count; i++) {
    await page.keyboard.press("Tab");
    const focused = await buttons
      .nth(i)
      .evaluate((button) => button === button.ownerDocument.activeElement);
    if (!focused) problems.push(`Tab from action ${i - 1} does not reach action ${i}`);
  }
  const layout = await actions.evaluate((row) => {
    const view = row.ownerDocument.defaultView;
    if (!view) throw new Error("no window");
    const style = view.getComputedStyle(row);
    const bounds = row.getBoundingClientRect();
    return {
      left: bounds.left + Number.parseFloat(style.paddingLeft),
      right: bounds.right - Number.parseFloat(style.paddingRight),
      window: row.ownerDocument.documentElement.clientWidth,
      boxes: [...row.querySelectorAll(":scope > button")].map((button) => {
        const box = button.getBoundingClientRect();
        return {
          name: button.textContent?.trim() ?? "",
          left: box.left,
          right: box.right,
          top: box.top,
        };
      }),
    };
  });
  const [first] = layout.boxes;
  if (first?.name !== "Comment") problems.push(`"${first?.name}" comes first, not "Comment"`);
  for (const [i, box] of layout.boxes.entries()) {
    if (box.left < 0 || box.right > layout.window) problems.push(`"${box.name}" leaves the window`);
    const before = layout.boxes[i - 1];
    if (!before) continue;
    if (box.top < before.top - 0.5) problems.push(`"${box.name}" is drawn above "${before.name}"`);
    else if (Math.abs(box.top - before.top) <= 0.5 && box.left <= before.left)
      problems.push(`"${box.name}" is drawn left of "${before.name}" on one line`);
  }
  if (edge === "right") {
    const right = Math.max(...layout.boxes.map((box) => box.right));
    if (Math.abs(right - layout.right) > 1)
      problems.push(`the group ends at ${right}, not its row's right edge ${layout.right}`);
  } else {
    const left = Math.min(...layout.boxes.map((box) => box.left));
    if (Math.abs(left - layout.left) > 1)
      problems.push(`the group starts at ${left}, not its row's left edge ${layout.left}`);
  }
  return problems;
}

/** How long a file view may take to settle: its highlighter can fall back through every step. */
export const FILE_VIEW_SETTLED_MS = 90_000;

/**
 * The page's body, matched only once its file view has settled: drawn, or left as text. Until
 * then the renderer draws the file hidden over the plain numbered lines, so a line's text is
 * in the page twice.
 */
export function settledFileView(page: Page): Locator {
  const view = page.locator('.file-view[data-drawn="file"], .file-view[data-drawn="text"]');
  return page.locator("body").filter({ has: view });
}

/**
 * Resolves once the console messages `page` logged before the call have reached the test's
 * listeners: they arrive in the order they were logged (measured: 500 of 500 errors logged
 * before a marker arrived before it in each of 50 runs, Playwright 1.65.1's Chromium 159), so
 * one logged now arrives after them.
 * Page errors arrive through another DevTools event, and their order against console messages
 * is unverified.
 */
export async function consoleDrained(page: Page): Promise<void> {
  const marker = uniqueId("drained");
  const logged = page.waitForEvent("console", (message) => message.text() === marker);
  logged.catch(() => undefined);
  await page.evaluate((text) => console.log(text), marker);
  await logged;
}

/**
 * Targets in `apps/web` smaller than 24 px without the spacing WCAG 2.2 success criterion 2.5.8
 * allows (https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum): axe's `target-size`
 * rule skips these alone, and every other rule still checks them.
 */
const UNDERSIZED_TARGETS = [".file-line > a"];

const described = (found: { violations: { id: string; nodes: { target: unknown[] }[] }[] }) =>
  found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);

/**
 * What axe finds against WCAG 2.0, 2.1 and 2.2 A and AA on `page` as it is now, but
 * `target-size` on `UNDERSIZED_TARGETS`.
 */
export async function violations(page: Page): Promise<string[]> {
  const everyRule = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .disableRules(["target-size"])
    .analyze();
  const targetSize = new AxeBuilder({ page }).withRules(["target-size"]);
  for (const selector of UNDERSIZED_TARGETS) targetSize.exclude(selector);
  return [...described(everyRule), ...described(await targetSize.analyze())];
}

/** `page` has no WCAG 2.x A or AA violation axe can find, in either colour scheme. */
export async function accessible(page: Page, name: string): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    expect(await violations(page), `${name}, ${colorScheme}`).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: "light" });
}

const PICKS = ["system", "light", "dark"] as const;
type Pick = (typeof PICKS)[number];
const OS_SCHEMES = ["light", "dark"] as const;
type OsScheme = (typeof OS_SCHEMES)[number];

const CONTROL = 'form[action="/appearance"]';
const pickButton = (page: Page, pick: Pick) =>
  page.locator(`${CONTROL} button[name="mode"][value="${pick}"]`);

export function rgbOf(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

/** How long a pick's post may take to be sent; a bound, so a failure is reported, not a hang. */
const POST_SENT_MS = 15_000;

/**
 * Picks `pick` in the site header as its own control does: the control's form is submitted
 * with the button as its submitter, which runs the page's handler exactly as a click would,
 * rather than clicked, since a modal dialog (the file finder) makes the header inert to the
 * pointer and pages are checked with one open. Returns the post it sent, once sent.
 *
 * The page queues picks and sends them one at a time; the post taken as this one's is the
 * first of `pick`'s mode sent after the submission. So no other pick of the page's may still
 * be waiting to be sent when it is made: callers wait for their own picks to be kept.
 */
async function submitPick(page: Page, pick: Pick, timeout = POST_SENT_MS) {
  const sent = page.waitForEvent("request", {
    predicate: (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/appearance" &&
      new URLSearchParams(request.postData() ?? "").get("mode") === pick,
    timeout,
  });
  // Handled at once: if finding the button outlasts this wait, its timeout must not surface as
  // an unhandled rejection beside the failure being reported. Awaiting `sent` still throws.
  sent.catch(() => undefined);
  await pickButton(page, pick).evaluate(
    (button) => {
      const submitter = button as unknown as {
        form: { requestSubmit(by: unknown): void } | null;
      };
      submitter.form?.requestSubmit(button);
    },
    undefined,
    { timeout },
  );
  return sent;
}

async function pickScheme(page: Page, pick: Pick): Promise<void> {
  const post = await submitPick(page, pick);
  // Ended, answered or not: the page posts with `redirect: "manual"`, and while any request is
  // routed (a test answering the API itself) Playwright reports that answer as a failure though
  // the server took it (measured with Playwright 1.63.0's Chromium). The cookie says which.
  // An answer that did arrive says, and a refusal is one whatever the cookie (System keeps
  // none, so a refused System pick from System would look kept).
  const answer = await post.response().catch(() => null);
  if (answer !== null) {
    expect(answer.status(), `the server answered ${pick}'s post`).toBeLessThan(400);
    await keepSetCookies(page, answer);
  }
  const cookie = (await page.context().cookies()).find((c) => c.name === "fyrden_theme");
  expect(cookie?.value ?? "system", `the server kept ${pick}`).toBe(pick);
}

async function settled(page: Page, pick: Pick, os: OsScheme): Promise<void> {
  await see(pickButton(page, pick)).toHaveAttribute("aria-pressed", "true");
  const root = page.locator("html");
  if (pick === "system") await see(root).not.toHaveAttribute("data-theme");
  else await see(root).toHaveAttribute("data-theme", pick);
  const shown = pick === "system" ? os : pick;
  await see(page.locator("body")).toHaveCSS("background-color", rgbOf(FJORD[shown].page.bg));
  // The renderer draws in the browser, and a drawing under way is replaced when it lands.
  await see(page.locator('[data-drawn="waiting"]')).toHaveCount(0, { timeout: 30_000 });
}

/**
 * `page` has no WCAG 2.x A or AA violation axe can find in any of the six states a visitor
 * can see it in: System, Light and Dark picked in the site header, each under an operating
 * system in light and in dark. Each is picked through the header's own control, so the
 * page's theme state and whatever follows it change as they would for a visitor; the page
 * is left with the pick and the scheme it started with. Needs a hydrated page, and no pick of
 * its own still waiting to be sent (see `submitPick`).
 */
export async function accessibleInEveryTheme(page: Page, name: string): Promise<void> {
  await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
  const startPick = await page
    .locator(`${CONTROL} button[aria-pressed="true"]`)
    .getAttribute("value");
  if (!PICKS.includes(startPick as Pick)) throw new Error(`No colour scheme is picked: ${name}`);
  const startOs: OsScheme = (await page.evaluate(
    () =>
      (globalThis as unknown as { matchMedia(query: string): { matches: boolean } }).matchMedia(
        "(prefers-color-scheme: dark)",
      ).matches,
  ))
    ? "dark"
    : "light";
  let failure: unknown = null;
  try {
    for (const pick of PICKS) {
      await pickScheme(page, pick);
      for (const os of OS_SCHEMES) {
        await page.emulateMedia({ colorScheme: os });
        await settled(page, pick, os);
        expect(await violations(page), `${name}, ${pick} picked, the system in ${os}`).toEqual([]);
      }
    }
  } catch (error) {
    failure = error;
  }
  if (failure !== null) {
    // Put back, best effort and bounded, without waiting on what failed: the failure is what
    // to report.
    await page.emulateMedia({ colorScheme: startOs }).catch(() => undefined);
    await submitPick(page, startPick as Pick, 5_000).catch(() => undefined);
    throw failure;
  }
  await page.emulateMedia({ colorScheme: startOs });
  await pickScheme(page, startPick as Pick);
  await settled(page, startPick as Pick, startOs);
}
