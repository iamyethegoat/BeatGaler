// The covers of shared beats: past the limit goes the one not used for the longest time, not the one that arrived first.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSharedItems } from "../../src/features/library/catalog/catalogSharedItems";

const real = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
let made = 0;
const dropped: string[] = [];
beforeEach(() => { made = 0; dropped.length = 0; URL.createObjectURL = () => `blob:${made++}`; URL.revokeObjectURL = (url) => { dropped.push(url); }; });
afterEach(() => { URL.createObjectURL = real.create; URL.revokeObjectURL = real.revoke; });

it("a cover seen again is kept over one that was not", async () => {
  const grantedFile = vi.fn(async () => ({ blob: new Blob(["x"]) }));
  const items = createSharedItems({ cowork: {} as never, media: { grantedFile, acquireGranted: vi.fn() } as never });
  const cover = (n: number) => items.loadFolderCover({ ownerId: "u2", grantId: "g" }, `b${n}`, { fileId: `f${n}`, revision: "1" });
  for (let n = 0; n < 160; n++) await cover(n);
  const first = await cover(0);
  await cover(160);
  expect(dropped).toEqual(["blob:1"]);
  expect(await cover(0)).toBe(first);
  expect(grantedFile).toHaveBeenCalledTimes(161);
});
