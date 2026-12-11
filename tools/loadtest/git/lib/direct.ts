import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { CREDENTIAL_DEBUG_REFUSAL, credentialDebugOn } from "../../../ci/src/push-load.ts";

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

const CREDENTIAL_HEADERS = new Set(["authorization", "x-fyrden-bootstrap-secret"]);

/**
 * One request straight to `url` on a connection of its own (`agent: false`):
 * no proxy, whether from the environment, NODE_USE_ENV_PROXY or a global
 * fetch dispatcher, and no redirect followed. For every request that carries
 * the token or the bootstrap secret. Such a request is refused while Node's
 * debug output could print it (`credentialDebugOn`).
 */
export function directRequest(url: string | URL, init: DirectInit = {}): Promise<DirectResponse> {
  const target = new URL(url);
  const carriesCredentials = Object.keys(init.headers ?? {}).some((name) =>
    CREDENTIAL_HEADERS.has(name.toLowerCase()),
  );
  if (carriesCredentials && credentialDebugOn())
    return Promise.reject(new Error(CREDENTIAL_DEBUG_REFUSAL));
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
