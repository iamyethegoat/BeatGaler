import { describe, expect, it } from "vitest";
import { pickCoverIds, pickCovers } from "../../src/design-system/pileCovers";

const ids = Array.from({ length: 12 }, (_, i) => `b${i}`);

describe("pileCovers", () => {
  it("shows 3 of the candidates, the same ones for the same pile while the page is open", () => {
    const pick = pickCoverIds(ids, "fo-1");
    expect(pick).toHaveLength(3);
    expect(new Set(pick).size).toBe(3);
    for (const id of pick) expect(ids).toContain(id);
    expect(pickCoverIds(ids, "fo-1")).toEqual(pick);
    expect(pickCoverIds([...ids].reverse(), "fo-1")).toEqual(pick); // a new order of the same beats keeps the pile
  });
  it("is not always the first ones: different piles land on different covers", () => {
    const picks = new Set(Array.from({ length: 40 }, (_, i) => pickCoverIds(ids, `fo-${i}`).join(",")));
    expect(picks.size).toBeGreaterThan(10);
    expect([...picks].some((p) => p !== "b0,b1,b2")).toBe(true);
  });
  it("keeps every cover when there are 3 or fewer, in their order", () => {
    expect(pickCoverIds(["a", "b"], "x")).toEqual(["a", "b"]);
    expect(pickCovers([{ beatId: "a" }], "x", (c) => c.beatId)).toEqual([{ beatId: "a" }]);
  });
});
