import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";

/** Sets the storage limit of account `accountId` to `bytes`. */
export async function setStorageLimit(accountId: string, bytes: number): Promise<void> {
  const stub = env.ORG.getByName(accountId);
  await stub.quotaLimits();
  await runInDurableObject(stub, (_: unknown, state) => {
    state.storage.sql.exec(
      `INSERT INTO quota_limits (id, max_storage_bytes, updated_at) VALUES (1, ?, 0)
       ON CONFLICT (id) DO UPDATE SET max_storage_bytes = excluded.max_storage_bytes`,
      bytes,
    );
  });
}
