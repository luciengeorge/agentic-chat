import type { Connector, SourceFile } from "#learn/connectors/types";

/**
 * Stage file metadata and ACLs before taking the tenant lock. Content stays
 * with the connector. The sync algorithms can then replay the same snapshot
 * without holding a database connection over network requests or retries.
 */
export async function fetchDriveSnapshot(source: Connector, cursor?: string, heartbeat?: () => Promise<void>) {
  const delta = cursor ? await source.delta(cursor) : undefined;
  const next = delta?.cursor ?? (await source.latestCursor());
  const pages: SourceFile[][] = [];
  const permissions = new Map<string, string[]>();

  async function stage(file: SourceFile) {
    await heartbeat?.();
    permissions.set(file.id, await source.permissions(file.id));
  }
  if (delta) {
    for (const change of delta.changes) if (change.type === "file") await stage(change.file);
  } else {
    for await (const page of source.crawl()) {
      await heartbeat?.();
      for (const file of page) await stage(file);
      pages.push(page);
    }
  }

  const snapshot: Connector = {
    ...source,
    latestCursor: async () => next,
    async *crawl() {
      if (delta) throw new Error("Cannot crawl a delta snapshot");
      yield* pages;
    },
    async delta(from) {
      if (!delta || from !== cursor) throw new Error("Unexpected delta cursor");
      return delta;
    },
    async permissions(id) {
      const grants = permissions.get(id);
      if (!grants) throw new Error("Missing staged permissions");
      return grants;
    },
  };
  return snapshot;
}
