import type { Target } from "./config.ts";
import { type DirectResponse, directRequest } from "./direct.ts";

function api(target: Target, method: string, path: string, body?: unknown) {
  return directRequest(new URL(`/api${path}`, target.origin), {
    method,
    headers: {
      Authorization: `Bearer ${target.token}`,
      ...(method !== "GET" && { "Idempotency-Key": crypto.randomUUID() }),
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

function refused(res: DirectResponse, what: string): Error {
  return new Error(`${what}: HTTP ${res.status} ${res.body.toString("utf8", 0, 300)}`);
}

function json<T>(res: DirectResponse): T {
  return JSON.parse(res.body.toString("utf8")) as T;
}

export async function createRepo(target: Target, name: string): Promise<string> {
  const res = await api(target, "POST", "/user/repos", { name });
  if (res.status !== 201) throw refused(res, `creating ${name}`);
  return json<{ full_name: string }>(res).full_name;
}

/** Deletes a repository the run made; returns the status (202 or 204 when accepted). */
export async function deleteRepo(target: Target, fullName: string): Promise<number> {
  return (await api(target, "DELETE", `/repos/${fullName}`)).status;
}

export async function openPull(
  target: Target,
  fullName: string,
  head: string,
  base: string,
): Promise<number> {
  const res = await api(target, "POST", `/repos/${fullName}/pulls`, {
    title: "Load harness pull request",
    head,
    base,
  });
  if (res.status !== 201) throw refused(res, "opening a pull request");
  return json<{ number: number }>(res).number;
}
