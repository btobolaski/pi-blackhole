import { describe, it, expect } from "vitest";
import { getActiveLineageEntryIds } from "../src/core/lineage.js";

describe("getActiveLineageEntryIds", () => {
  it("returns IDs from active branch", () => {
    const ids = getActiveLineageEntryIds({
      getBranch: () => [{ id: "a" }, { id: "b" }, { id: "c" }],
    });
    expect([...ids]).toEqual(["a", "b", "c"]);
  });

  it.each([{ branch: [] }, { branch: undefined }, { branch: null }])(
    "does not widen an absent branch ($branch)",
    ({ branch }) => {
      const manager = {
        getBranch: () => branch,
        getEntries: () => [{ id: "abandoned" }],
      };
      expect([...getActiveLineageEntryIds(manager)]).toEqual([]);
    },
  );

  it("does not fall back to all entries when getBranch throws", () => {
    const manager = {
      getBranch: () => {
        throw new Error("boom");
      },
      getEntries: () => [{ id: "abandoned" }],
    };
    expect([...getActiveLineageEntryIds(manager)]).toEqual([]);
  });
});
