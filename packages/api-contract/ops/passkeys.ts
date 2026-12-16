import { z } from "zod";
import { defineOperation, NoContent } from "../src/op.js";

/*
 * A user's passkeys, managed from a web session only. Adding one and signing
 * in with one are browser ceremonies under `/auth/passkeys`, not operations.
 */

const MAX_PASSKEYS = 20;

export const Passkey = z.object({
  id: z.string().describe("The credential id (base64url)."),
  name: z.string().nullable(),
  created_at: z.number().int().describe("Unix time in milliseconds."),
  last_used_at: z
    .number()
    .int()
    .nullable()
    .describe("When it last signed in (Unix milliseconds), or null."),
});

export const listUserPasskeys = defineOperation({
  id: "users.passkeys.list",
  method: "GET",
  path: "/user/passkeys",
  summary: "List your passkeys",
  description: `Your passkeys (at most ${MAX_PASSKEYS}), oldest first. Web sessions only (any other credential: 403).`,
  input: z.object({}),
  output: z.object({ passkeys: z.array(Passkey).max(MAX_PASSKEYS) }),
  permission: "passkeys:read",
  principals: ["user"],
  rateLimit: "read",
  idempotency: "none",
  noStore: true,
  mcp: false,
});

export const deleteUserPasskey = defineOperation({
  id: "users.passkeys.delete",
  method: "DELETE",
  path: "/user/passkeys/{passkey_id}",
  summary: "Remove a passkey",
  description:
    "Removes one of your passkeys: it signs in no more (sessions it started go on). Only from Fyrden's own pages (403 `cross_origin` unless the request's `Origin` is this API's), in a session started with a passkey (403 `passkey_required` in one started with a token). 404 `passkey_not_found` for one not yours. A retry with the same `Idempotency-Key` in the same session gets the first answer, whatever its `Origin`, and removes nothing. Web sessions only.",
  input: z.object({
    // WebAuthn: a credential id is at most 1023 bytes (https://www.w3.org/TR/webauthn-3/#credential-id).
    passkey_id: z.string().min(1).max(1364).describe("The passkey's id."),
  }),
  output: NoContent,
  permission: "passkeys:write",
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  duringMaintenance: true,
  successStatus: 204,
  mcp: false,
});
