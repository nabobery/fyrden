import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";

export interface DirectInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly timeoutMs?: number;
}

export interface DirectResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

const HEADER_PRINTING_MODULES = ["http", "https", "http2", "net", "tls"];
const CREDENTIAL_HEADERS = new Set(["authorization", "x-fyrden-bootstrap-secret"]);

/**
 * Whether `NODE_DEBUG` turns on debug output of a module that can print
 * request headers. Read as Node reads it: comma-separated names, any case,
 * `*` as a wildcard ([util.debuglog](https://nodejs.org/docs/latest-v24.x/api/util.html#utildebuglogsection-callback), verified).
 */
export function debugPrintsHeaders(nodeDebug: string | undefined): boolean {
  return (nodeDebug ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "")
    .some((name) => {
      const escaped = name.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
      const pattern = new RegExp(`^${escaped}$`, "i");
      return HEADER_PRINTING_MODULES.some((module) => pattern.test(module));
    });
}

/**
 * One request straight to `url` on a connection of its own (`agent: false`):
 * no proxy, whether from the environment, NODE_USE_ENV_PROXY or a global
 * fetch dispatcher, and no redirect followed. For every request that carries
 * the token or the bootstrap secret. Such a request is refused while
 * `NODE_DEBUG` could print its headers (`debugPrintsHeaders`).
 */
export function directRequest(url: string | URL, init: DirectInit = {}): Promise<DirectResponse> {
  const target = new URL(url);
  const carriesCredentials = Object.keys(init.headers ?? {}).some((name) =>
    CREDENTIAL_HEADERS.has(name.toLowerCase()),
  );
  if (carriesCredentials && debugPrintsHeaders(process.env.NODE_DEBUG))
    return Promise.reject(
      new Error(
        "NODE_DEBUG turns on debug output that can print request headers, which carry a credential: unset it",
      ),
    );
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((done, fail) => {
    const req = send(
      target,
      {
        method: init.method ?? "GET",
        headers: init.headers,
        agent: false,
        timeout: init.timeoutMs ?? 60_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
        res.on("error", fail);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${req.method} ${target.pathname}: timed out`)));
    req.on("error", fail);
    req.end(init.body);
  });
}
