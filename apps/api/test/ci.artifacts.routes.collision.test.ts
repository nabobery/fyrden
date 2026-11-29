// `twirp` is no reserved handle, so an account of that name may own a
// repository named `github.actions.results.api.v1.ArtifactService`, whose git
// paths start with the artifact service's prefix. Only the service's five
// methods are its own: git's endpoints for that repository, with or without
// `.git`, still reach git smart HTTP, and any other path the rest of the app.
// The handle is fixed, so this file creates that account once.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ARTIFACT_TWIRP_PREFIX } from "../src/ci/artifacts/twirp.js";
import { basic, createRepo, gitFetch } from "./helpers/git-http.js";
import { principalWithToken } from "./helpers/principals.js";

const REPO = "github.actions.results.api.v1.ArtifactService";
const METHODS = [
  "CreateArtifact",
  "FinalizeArtifact",
  "ListArtifacts",
  "GetSignedArtifactURL",
  "DeleteArtifact",
];

function pkt(line: string): string {
  return (new TextEncoder().encode(line).length + 4).toString(16).padStart(4, "0") + line;
}

const LS_REFS = [pkt("command=ls-refs\n"), pkt("object-format=sha1\n"), "0001", "0000"].join("");

let auth: Record<string, string>;

beforeAll(async () => {
  const owner = await principalWithToken();
  await env.DIRECTORY.prepare("UPDATE principals SET handle = 'twirp' WHERE id = ?")
    .bind(owner.principalId)
    .run();
  await createRepo(owner.principalId, REPO);
  auth = { Authorization: basic(owner.token) };
});

describe("a repository whose git paths start with the artifact service's prefix", () => {
  it("is still served by git smart HTTP, with and without .git", async () => {
    expect(ARTIFACT_TWIRP_PREFIX).toBe(`/twirp/${REPO}/`);
    for (const repo of [REPO, `${REPO}.git`]) {
      for (const service of ["git-upload-pack", "git-receive-pack"]) {
        const refs = await gitFetch(`/twirp/${repo}/info/refs?service=${service}`, {
          headers: auth,
        });
        expect(refs.status, `${repo} ${service}`).toBe(200);
        expect(refs.headers.get("Content-Type")).toBe(`application/x-${service}-advertisement`);
        await refs.arrayBuffer();
      }
      const upload = await gitFetch(`/twirp/${repo}/git-upload-pack`, {
        method: "POST",
        headers: {
          ...auth,
          "Content-Type": "application/x-git-upload-pack-request",
          "Git-Protocol": "version=2",
        },
        body: LS_REFS,
      });
      expect(upload.status, repo).toBe(200);
      expect(upload.headers.get("Content-Type")).toBe("application/x-git-upload-pack-result");
      await upload.arrayBuffer();
    }
  });

  it("leaves git's receive-pack and chunked upload paths to git", async () => {
    const receive = await gitFetch(`/twirp/${REPO}/git-receive-pack`, {
      method: "POST",
      headers: {
        ...auth,
        "Content-Type": "application/x-git-receive-pack-request",
        "Content-Length": "4",
      },
      body: "0000",
    });
    expect(receive.status).toBe(200);
    expect(receive.headers.get("Content-Type")).toBe("application/x-git-receive-pack-result");
    expect(new Uint8Array(await receive.arrayBuffer())).toEqual(new Uint8Array(0));
    const part = await gitFetch(`/twirp/${REPO}/uploads/01ARZ3NDEKTSV4RRFFQ69G5FAV/parts/1`, {
      method: "PUT",
      headers: { ...auth, "Content-Length": "1" },
      body: new Uint8Array(1),
    });
    expect(part.headers.get("Content-Type")).toContain("application/problem+json");
    expect(await part.text()).not.toContain("bad_route");
  });

  it("keeps the five methods, and single-segment unknown ones, on the artifact service", async () => {
    for (const method of METHODS) {
      const res = await gitFetch(`${ARTIFACT_TWIRP_PREFIX}${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(res.status, method).toBe(401);
      expect(await res.json(), method).toMatchObject({ code: "unauthenticated" });
    }
    const unknown = await gitFetch(`${ARTIFACT_TWIRP_PREFIX}MigrateArtifact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ code: "bad_route" });
    const deeper = await gitFetch(`${ARTIFACT_TWIRP_PREFIX}CreateArtifact/more`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(deeper.status).toBe(404);
    expect(await deeper.text()).not.toContain("bad_route");
  });
});
