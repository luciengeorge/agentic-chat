// @vitest-environment node
import { expect, it, vi } from "vitest";

import type { Connector, SourceFile } from "#learn/connectors/types";

import { fetchDriveSnapshot } from "./drive-snapshot";

const file: SourceFile = { id: "a", name: "x", path: "/x", mimeType: "text/plain", version: "1", contentHash: "abc" };

function fixture() {
  const permissions = vi.fn(async () => ["reader"]);
  const source = {
    latestCursor: async () => "start",
    async *crawl() {
      yield [file];
    },
    delta: async () => ({
      cursor: "end",
      changes: [
        { type: "file" as const, file },
        { type: "deleted" as const, id: "old" },
      ],
    }),
    permissions,
    subscribe: vi.fn(),
    renew: vi.fn(),
    content: vi.fn(),
  } satisfies Connector;
  return { source, permissions };
}

it("stages crawl permissions before replay", async () => {
  const { source, permissions } = fixture();
  const staged = await fetchDriveSnapshot(source);
  expect(permissions).toHaveBeenCalledTimes(1);
  expect(await staged.latestCursor()).toBe("start");
  for await (const page of staged.crawl()) expect(page).toEqual([file]);
  expect(await staged.permissions("a")).toEqual(["reader"]);
  await expect(staged.permissions("missing")).rejects.toThrow();
  expect(permissions).toHaveBeenCalledTimes(1);
});

it("preserves deletes and refuses to replay a delta at another cursor", async () => {
  const { source, permissions } = fixture();
  const staged = await fetchDriveSnapshot(source, "start");
  expect(permissions).toHaveBeenCalledExactlyOnceWith("a");
  expect(await staged.delta("start")).toEqual(await source.delta());
  await expect(staged.delta("other")).rejects.toThrow();
});

it.each([undefined, "start"])("stops fetching when the lease is lost (cursor %s)", async (cursor) => {
  const { source, permissions } = fixture();
  await expect(
    fetchDriveSnapshot(source, cursor, async () => {
      throw new Error("lost lease");
    }),
  ).rejects.toThrow("lost lease");
  expect(permissions).not.toHaveBeenCalled();
});
