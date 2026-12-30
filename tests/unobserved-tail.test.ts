import { describe, expect, test } from "vitest";
import { buildOwnCut, unobservedCompactionState } from "../src/hooks/before-compact.js";
import { Runtime } from "../src/om/runtime.js";
import {
  observation,
  observationsRecordedEntry,
  rawMessage,
  compactionEntry,
  customMessage,
} from "./fixtures/session.js";

const covered = (id = "m2") =>
  observationsRecordedEntry("om1", {
    coversUpToId: id,
    observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["m1", "m2"] })],
  });
const history = () => [
  rawMessage("m1", "old request"),
  rawMessage("m2", "old answer", { message: { role: "assistant", content: "old answer" } }),
  rawMessage("m3", "pending request"),
  rawMessage("m4", "pending answer", { message: { role: "assistant", content: "pending answer" } }),
  rawMessage("m5", "latest request"),
];

describe("unobserved compaction state", () => {
  const config = new Runtime().config;
  const entries = [...history(), covered()];
  const state = unobservedCompactionState(entries, config);

  test("ignores raw growth after the coverage cut", () => {
    expect(unobservedCompactionState([...entries, rawMessage("m6", "more work")], config)).toBe(
      state,
    );
  });

  test("tracks changes to config", () => {
    expect(unobservedCompactionState(entries, { ...config, compactAfterTokens: 1 })).not.toBe(
      state,
    );
  });

  test("tracks new OM entries without a change in coverage", () => {
    const followUp = { ...covered(), id: "om2" };
    expect(unobservedCompactionState([...entries, followUp], config)).not.toBe(state);
  });

  test.each([{ customType: "other.extension" }, {}])(
    "ignores custom entries that do not belong to OM: %j",
    (metadata) => {
      const unrelated = { type: "custom", id: "other", ...metadata };
      expect(unobservedCompactionState([...entries, unrelated], config)).toBe(state);
    },
  );

  test("tracks a compaction that kept the same cut", () => {
    const compacted = [...entries, compactionEntry("c1", { firstKeptEntryId: "m3" })];
    expect(unobservedCompactionState(compacted, config)).not.toBe(state);
  });

  test("tracks a change to the cut with the same entry IDs", () => {
    expect(unobservedCompactionState([...history(), covered("m3")], config)).not.toBe(state);
  });

  test("records the cancellation reason when there is nothing to cut", () => {
    expect(JSON.parse(unobservedCompactionState([], config))).toEqual([
      "no_live_messages",
      [],
      config,
    ]);
  });
});

describe("unobserved tail", () => {
  test("selects covered messages past an undelivered assistant entry", () => {
    const entries = [
      rawMessage("aborted", "", { message: { role: "assistant", content: [] } }),
      ...history(),
      covered(),
    ];

    expect(buildOwnCut(entries, "m5", "unobserved")).toMatchObject({
      ok: true,
      firstKeptEntryId: "m3",
      selectedIds: ["aborted", "m1", "m2"],
    });
  });
  test("keeps Pi's recent tail when its cut precedes completed coverage", () => {
    expect(buildOwnCut([...history(), covered()], "m2", "unobserved")).toMatchObject({
      firstKeptEntryId: "m2",
      selectedIds: ["m1"],
    });
  });

  test.each([
    { overflow: false, firstKeptEntryId: "m1" },
    { overflow: true, firstKeptEntryId: "m3" },
  ])(
    "chooses $firstKeptEntryId with an early Pi cut (overflow: $overflow)",
    ({ overflow, firstKeptEntryId }) => {
      expect(
        buildOwnCut([...history(), covered()], "m1", "unobserved", { overflow }),
      ).toMatchObject({ firstKeptEntryId });
    },
  );

  test.each([undefined, "om1"])(
    "keeps the last message when coverage reaches the live tip (Pi cut: %s)",
    (piCut) => {
      expect(buildOwnCut([...history(), covered("m5")], piCut, "unobserved")).toMatchObject({
        firstKeptEntryId: "m5",
        selectedIds: ["m1", "m2", "m3", "m4"],
      });
    },
  );

  test("resolves a metadata cut to the next conversation entry", () => {
    const [first, ...rest] = history();
    const entries = [first, { id: "meta", type: "model_change" }, ...rest, covered("m5")];
    expect(buildOwnCut(entries, "meta", "unobserved")).toMatchObject({
      firstKeptEntryId: "m2",
      selectedIds: ["m1"],
    });
  });

  test("ignores a Pi cut before the active window", () => {
    const entries = [
      ...history(),
      covered("m5"),
      compactionEntry("c1", { firstKeptEntryId: "m3" }),
    ];
    expect(buildOwnCut(entries, "m1", "unobserved")).toMatchObject({
      firstKeptEntryId: "m5",
      selectedIds: ["m3", "m4"],
    });
  });

  test("a live window with only custom messages has no messages to summarize", () => {
    const entries = [
      rawMessage("m1", "already compacted"),
      customMessage("custom", "visible extension message"),
      compactionEntry("c1", { firstKeptEntryId: "custom" }),
    ];
    expect(buildOwnCut(entries, "custom", "unobserved")).toEqual({
      ok: false,
      reason: "no_live_messages",
    });
  });

  test("cuts only completed OM coverage, not Pi's later cut", () => {
    expect(buildOwnCut([...history(), covered()], "m5", "unobserved")).toMatchObject({
      ok: true,
      firstKeptEntryId: "m3",
      selectedIds: ["m1", "m2"],
    });
  });
  test.each([undefined, "missing", "om1"])(
    "without a valid source coverage anchor (%s), retains all originals",
    (id) => {
      const entries = history();
      if (id) entries.push(covered(id));
      expect(buildOwnCut(entries, "m5", "unobserved")).toMatchObject({
        ok: true,
        firstKeptEntryId: "m1",
        selectedIds: [],
      });
    },
  );
  test("prior compaction leaves the unobserved active window unsummarized", () => {
    expect(
      buildOwnCut(
        [
          ...history(),
          compactionEntry("c1", { firstKeptEntryId: "m5" }),
          compactionEntry("c2", { firstKeptEntryId: "m5" }),
        ],
        "m5",
        "unobserved",
      ),
    ).toMatchObject({ ok: true, firstKeptEntryId: "m5", selectedIds: [] });
  });
  test("backs up to the tool call rather than splitting it from its result", () => {
    const entries = history();
    entries[1] = rawMessage("m2", "", {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call1", name: "read", arguments: {} }],
      },
    });
    entries[2] = rawMessage("m3", "", {
      message: {
        role: "toolResult",
        toolCallId: "call1",
        toolName: "read",
        content: [{ type: "text", text: "result" }],
      },
    });
    expect(buildOwnCut([...entries, covered()], "m5", "unobserved")).toMatchObject({
      ok: true,
      firstKeptEntryId: "m2",
      selectedIds: ["m1"],
    });
  });
  test("unanchored facts do not count as completed coverage", () => {
    const marker = covered();
    marker.customType = "om.observations.unanchored";
    expect(buildOwnCut([...history(), marker], "m5", "unobserved")).toMatchObject({
      ok: true,
      firstKeptEntryId: "m1",
    });
  });
  test("empty history cancels", () => {
    expect(buildOwnCut([], undefined, "unobserved")).toEqual({
      ok: false,
      reason: "no_live_messages",
    });
  });
});

test("disconnected completed batch cannot skip an earlier unobserved source", () => {
  const marker = observationsRecordedEntry("om1", {
    coversUpToId: "m4",
    observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["m3", "m4"] })],
  });
  expect(buildOwnCut([...history(), marker], "m5", "unobserved")).toMatchObject({
    firstKeptEntryId: "m1",
    selectedIds: [],
  });
});
test("pending custom source before first message stays in the raw suffix", () => {
  const entries = [
    { id: "custom1", type: "custom_message", content: "pending original", customType: "test" },
    ...history(),
  ];
  expect(buildOwnCut(entries, "m5", "unobserved")).toMatchObject({
    firstKeptEntryId: "custom1",
    selectedIds: [],
  });
});

test("a user message inside an unfinished tool interaction is not a safe cut", () => {
  const entries = [
    rawMessage("m1", "start"),
    rawMessage("m2", "", {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "t", name: "read", arguments: {} }],
      },
    }),
    rawMessage("m3", "interruption"),
    rawMessage("m4", "", {
      message: {
        role: "toolResult",
        toolCallId: "t",
        toolName: "read",
        content: [{ type: "text", text: "result" }],
      },
    }),
    covered(),
  ];
  expect(buildOwnCut(entries, "m3", "unobserved")).toMatchObject({
    firstKeptEntryId: "m2",
    selectedIds: ["m1"],
  });
});
