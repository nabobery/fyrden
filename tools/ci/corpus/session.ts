import type { FyrdenClient } from "@fyrden/sdk";

/** A token the driver calls the API and pushes with, and its client. */
export interface Session {
  readonly token: string;
  readonly api: FyrdenClient;
}

/**
 * A new personal access token for the user, minted by an administrator. The API limits each
 * token's writes (log reads and pushes among them) per minute. A token the user mints with its own
 * token shares that token's limit; one an administrator mints has a limit of its own. One corpus
 * case stays well within it; the whole corpus on one token does not.
 */
export async function mintSession(
  admin: FyrdenClient,
  userId: string,
  client: (token: string) => FyrdenClient,
): Promise<Session> {
  const { token } = await admin.call("admin.tokens.create", {
    user_id: userId,
    type: "pat",
    scopes: [],
    expires_in_days: 1,
  });
  return { token, api: client(token) };
}
