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

/**
 * One request straight to `url` on a connection of its own (`agent: false`):
 * no proxy, whether from the environment, NODE_USE_ENV_PROXY or a global
 * fetch dispatcher, and no redirect followed. For every request that carries
 * the token or the bootstrap secret.
 */
export function directRequest(url: string | URL, init: DirectInit = {}): Promise<DirectResponse> {
  const target = new URL(url);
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
