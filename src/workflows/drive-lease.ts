import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { syncState } from "@/db/schema";
import { type Tx, withTenant } from "@/db/tenant";

import { CONNECTOR } from "./sync-common";

// This short-lived scope has its own cursor (a unique attempt ID). Heartbeats must never
// change the drive row's xmin, which guards the staged snapshot against stale writes.
const SCOPE = "drive:fetch";
const now = sql`clock_timestamp()`;
const cutoff = sql`clock_timestamp() - interval '5 minutes'`;

export async function withDriveLease<T>(
  tenantId: string,
  prepare: (heartbeat: () => Promise<void>) => Promise<(tx: Tx) => Promise<T>>,
): Promise<T | null> {
  const cursor = randomUUID();
  const [claimed] = await withTenant(tenantId, (tx) =>
    tx
      .insert(syncState)
      .values({ tenantId, connector: CONNECTOR, scope: SCOPE, cursor, updatedAt: now })
      .onConflictDoUpdate({
        target: [syncState.tenantId, syncState.connector, syncState.scope],
        set: { cursor, updatedAt: now },
        setWhere: sql`${syncState.updatedAt} <= ${cutoff}`,
      })
      .returning({ cursor: syncState.cursor }),
  );
  if (!claimed) return null;

  const owned = and(
    eq(syncState.tenantId, tenantId),
    eq(syncState.connector, CONNECTOR),
    eq(syncState.scope, SCOPE),
    eq(syncState.cursor, cursor),
  );
  const live = and(owned, sql`${syncState.updatedAt} > ${cutoff}`);
  let renewedAt = performance.now();
  async function heartbeat() {
    if (performance.now() - renewedAt < 60_000) return;
    const [renewed] = await withTenant(tenantId, (tx) =>
      tx.update(syncState).set({ updatedAt: now }).where(live).returning({ cursor: syncState.cursor }),
    );
    if (!renewed) throw new Error("Drive lease expired during fetch");
    renewedAt = performance.now();
  }

  try {
    const apply = await prepare(heartbeat);
    return await withTenant(tenantId, async (tx) => {
      // Deleting inside the write transaction fences stale attempts and blocks a new
      // claim until the snapshot and its outbox entries commit together.
      const [held] = await tx.delete(syncState).where(live).returning({ cursor: syncState.cursor });
      if (!held) throw new Error("Drive lease expired before apply");
      return apply(tx);
    });
  } catch (error) {
    await withTenant(tenantId, (tx) => tx.delete(syncState).where(owned));
    throw error;
  }
}
