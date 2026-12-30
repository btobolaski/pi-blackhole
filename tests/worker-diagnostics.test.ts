/**
 * Entry-level worker diagnostics (#200).
 *
 * Each OM memory entry records the exact model identity, thinking level and
 * aggregated provider usage that produced it. The metadata lives on the entry
 * `data` payload only: ledger folds and worker renderers read content fields,
 * so it can never reach an observer/reflector/dropper prompt.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const testDir = join(tmpdir(), `pi-blackhole-worker-diagnostics-${process.pid}-${Date.now()}`);

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, getAgentDir: () => testDir };
});

const runObserverSpy = vi.hoisted(() => vi.fn());
const runReflectorSpy = vi.hoisted(() => vi.fn());
const runDropperSpy = vi.hoisted(() => vi.fn());

vi.mock("../src/om/agents/observer/agent.js", () => ({
  runObserver: runObserverSpy,
}));
vi.mock("../src/om/agents/reflector/agent.js", () => ({
  runReflector: runReflectorSpy,
}));
vi.mock("../src/om/agents/dropper/agent.js", () => ({
  runDropper: runDropperSpy,
}));

import {
  runDropperStage,
  runObserverStage,
  runReflectorStage,
  type ConsolidationCtx,
} from "../src/om/consolidation.js";
import {
  DEBUG_LOG_RELATIVE_PATH,
  flushDebugLog,
  withDebugLogContext,
} from "../src/om/debug-log.js";
import {
  OM_OBSERVATIONS_DROPPED,
  OM_OBSERVATIONS_RECORDED,
  OM_REFLECTIONS_RECORDED,
  buildObservationsDroppedData,
  buildObservationsRecordedData,
  buildObservationsUnanchoredData,
  buildReflectionsRecordedData,
  isObservationsDroppedData,
  isObservationsRecordedData,
  isObservationsRecordedEntry,
  isObservationsUnanchoredData,
  isReflectionsRecordedData,
  isWorkerUsage,
  type WorkerUsage,
} from "../src/om/ledger/index.js";
import { Runtime } from "../src/om/runtime.js";
import type { WorkerCallUsage, WorkerUsageCallback } from "../src/om/worker-usage.js";
import { createExtensionApiDouble } from "./fixtures/pi-extension-api.js";
import {
  observation,
  observationsRecordedEntry,
  rawMessage,
  reflection,
  type TestEntry,
} from "./fixtures/session.js";

const usage: WorkerUsage = {
  calls: 2,
  failedCalls: 1,
  durationMs: 500,
  input: 30,
  output: 12,
  cacheRead: 4,
  cacheWrite: 2,
  modelsTried: ["diag-provider/diag-model"],
};

const callUsage: WorkerCallUsage = {
  input: 11,
  output: 7,
  cacheRead: 3,
  cacheWrite: 2,
  durationMs: 987_654_321,
  failed: false,
};

const chargedUsage: Usage = {
  input: 11,
  output: 7,
  cacheRead: 3,
  cacheWrite: 2,
  totalTokens: 23,
  cost: {
    input: 0.01,
    output: 0.02,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0.03,
    totalFromProvider: true,
  },
};

function billedMessage(model: string, stopReason: "stop" | "error"): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "openrouter",
    model,
    responseModel: model + "-routed",
    usage: chargedUsage,
    stopReason,
    timestamp: 1,
  };
}

function resolvedModel(provider = "diag-provider", id = "diag-model"): any {
  return {
    ok: true,
    source: "session",
    model: { provider, id, contextWindow: 100_000 },
    apiKey: "test-key",
  };
}

function ctxWith(entries: TestEntry[]): ConsolidationCtx {
  return {
    cwd: "/tmp",
    hasUI: false,
    ui: undefined,
    model: undefined,
    modelRegistry: {
      find: () => undefined,
      getApiKeyAndHeaders: async () => ({ ok: false }),
    },
    sessionManager: {
      getBranch: () => entries,
      getSessionId: () => "test-session",
    },
  } as unknown as ConsolidationCtx;
}

function makeRuntime(): Runtime {
  const runtime = new Runtime();
  runtime.config.memory = true;
  runtime.config.observeAfterTokens = 1;
  runtime.config.reflectAfterTokens = 100;
  runtime.config.sessionFallback = false;
  return runtime;
}

function debugEvents(): Array<{ event: string; data: Record<string, unknown> }> {
  const path = join(testDir, DEBUG_LOG_RELATIVE_PATH);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; data: Record<string, unknown> });
}

beforeEach(() => {
  rmSync(join(testDir, "pi-blackhole"), { recursive: true, force: true });
  runObserverSpy.mockReset();
  runReflectorSpy.mockReset();
  runDropperSpy.mockReset();
});

afterAll(() => {
  rmSync(testDir, { recursive: true, force: true });
});

describe("ledger entry diagnostics", () => {
  it("records diagnostics on observations.recorded data", () => {
    const data = buildObservationsRecordedData([observation("aaaaaaaaaaaa")], "raw-1", "raw-0", {
      model: "diag-provider/diag-model",
      thinking: "high",
      usage,
    });
    if (!data) throw new Error("expected recorded data");

    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("high");
    expect(data.usage).toEqual(usage);
    expect(isObservationsRecordedData(data)).toBe(true);
  });

  it("records diagnostics on reflections.recorded data", () => {
    const data = buildReflectionsRecordedData(
      [reflection("bbbbbbbbbbbb", ["aaaaaaaaaaaa"])],
      "raw-1",
      { model: "diag-provider/diag-model", thinking: "medium", usage },
    );
    if (!data) throw new Error("expected recorded data");

    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("medium");
    expect(data.usage).toEqual(usage);
    expect(isReflectionsRecordedData(data)).toBe(true);
  });

  it("records diagnostics on observations.dropped data", () => {
    const data = buildObservationsDroppedData(["aaaaaaaaaaaa"], "raw-1", {
      model: "diag-provider/diag-model",
      thinking: "low",
      usage,
    });
    if (!data) throw new Error("expected dropped data");

    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("low");
    expect(data.usage).toEqual(usage);
    expect(isObservationsDroppedData(data)).toBe(true);
  });

  it("records diagnostics on observations.unanchored data", () => {
    const data = buildObservationsUnanchoredData([observation("aaaaaaaaaaaa")], {
      model: "diag-provider/diag-model",
      thinking: "low",
      usage,
    });
    if (!data) throw new Error("expected unanchored data");

    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("low");
    expect(data.usage).toEqual(usage);
    expect(isObservationsUnanchoredData(data)).toBe(true);
  });

  it("keeps a valid record when its diagnostics are malformed", () => {
    const data = {
      observations: [observation("aaaaaaaaaaaa")],
      coversUpToId: "raw-1",
      model: 42,
      thinking: [],
      usage: { calls: "many" },
    };

    expect(isObservationsRecordedData(data)).toBe(true);
    expect(
      isObservationsRecordedEntry({
        type: "custom",
        id: "entry-1",
        customType: OM_OBSERVATIONS_RECORDED,
        data,
      }),
    ).toBe(true);
  });

  it("validates a complete usage snapshot", () => {
    expect(isWorkerUsage(usage)).toBe(true);
  });

  it.each([
    ["negative calls", { ...usage, calls: -1 }],
    ["non-finite duration", { ...usage, durationMs: Number.POSITIVE_INFINITY }],
    ["non-array modelsTried", { ...usage, modelsTried: "one" }],
    ["empty model name", { ...usage, modelsTried: [""] }],
  ])("rejects a usage snapshot with %s", (_label, candidate) => {
    expect(isWorkerUsage(candidate)).toBe(false);
  });
});

describe("native Pi worker usage", () => {
  function setup(stage: "observer" | "reflector" | "dropper") {
    const runtime = makeRuntime();
    runtime.startSession("test-session");
    const generation = runtime.captureGeneration("test-session");
    const entries: TestEntry[] = [rawMessage("raw-1", "x".repeat(2000))];
    if (stage !== "observer") {
      const prior = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], relevance: "low" });
      entries.push(
        observationsRecordedEntry("marker-1", { observations: [prior], coversUpToId: "raw-1" }),
      );
    }
    const ctx = ctxWith(entries);
    const appendUsage = vi.fn();
    const pi = createExtensionApiDouble();
    const appendEntry = vi.fn();
    pi.appendUsage = appendUsage;
    pi.appendEntry = appendEntry;
    let attempt = 0;
    const resolve = async () => resolvedModel("openrouter", attempt++ === 0 ? "failed" : "success");
    const stages = {
      observer: {
        worker: runObserverSpy,
        result: { observations: [], emptyReason: { kind: "no_new_content" } },
        run: () => runObserverStage(pi, runtime, ctx, generation, resolve),
      },
      reflector: {
        worker: runReflectorSpy,
        result: { reflections: [reflection("bbbbbbbbbbbb", ["aaaaaaaaaaaa"])] },
        run: () => runReflectorStage(pi, runtime, ctx, generation, resolve),
      },
      dropper: {
        worker: runDropperSpy,
        result: ["aaaaaaaaaaaa"],
        run: () => runDropperStage(pi, runtime, ctx, generation, resolve, [], undefined),
      },
    };
    return { runtime, pi, appendEntry, appendUsage, ...stages[stage] };
  }

  it.each(["observer", "reflector", "dropper"] as const)(
    "records billed attempts and successful retries from the %s",
    async (stage) => {
      const h = setup(stage);
      h.worker
        .mockImplementationOnce(async ({ onUsage }: { onUsage: WorkerUsageCallback }) => {
          onUsage({ ...callUsage, failed: true }, billedMessage("failed", "error"));
          throw new Error("HTTP 503 Service Unavailable");
        })
        .mockImplementationOnce(async ({ onUsage }: { onUsage: WorkerUsageCallback }) => {
          onUsage(callUsage, billedMessage("success", "stop"));
          return h.result;
        });

      await h.run();

      expect(h.appendUsage.mock.calls).toEqual(
        ["failed-routed", "success-routed"].map((model) => [
          { kind: `blackhole-${stage}`, provider: "openrouter", model, usage: chargedUsage },
        ]),
      );
    },
  );

  it("records the requested model when no response model is reported", async () => {
    const h = setup("observer");
    h.worker.mockImplementationOnce(async ({ onUsage }: { onUsage: WorkerUsageCallback }) => {
      onUsage(callUsage, { ...billedMessage("requested", "stop"), responseModel: undefined });
      return h.result;
    });

    await h.run();

    expect(h.appendUsage).toHaveBeenCalledExactlyOnceWith({
      kind: "blackhole-observer",
      provider: "openrouter",
      model: "requested",
      usage: chargedUsage,
    });
  });

  it.each(["throws", "is absent"] as const)(
    "keeps the observation when appendUsage %s",
    async (outcome) => {
      const h = setup("observer");
      if (outcome === "throws") {
        h.appendUsage.mockImplementation(() => {
          throw new Error("usage write failed");
        });
      } else {
        Reflect.deleteProperty(h.pi, "appendUsage");
      }
      h.worker.mockImplementationOnce(async ({ onUsage }: { onUsage: WorkerUsageCallback }) => {
        onUsage(callUsage, billedMessage("worker", "stop"));
        return {
          observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] })],
          coverageComplete: true,
        };
      });

      await withDebugLogContext({ enabled: true }, h.run);
      flushDebugLog();

      expect({
        records: h.appendEntry.mock.calls.filter(([kind]) => kind === OM_OBSERVATIONS_RECORDED)
          .length,
        usageFailures: debugEvents().filter(({ event }) => event === "worker.usage_append_failed")
          .length,
      }).toEqual({ records: 1, usageFailures: outcome === "throws" ? 1 : 0 });
    },
  );

  it("does not record usage after the originating session changes", async () => {
    const h = setup("observer");
    h.worker.mockImplementationOnce(async ({ onUsage }: { onUsage: WorkerUsageCallback }) => {
      h.runtime.startSession("next-session");
      onUsage(callUsage, billedMessage("late", "stop"));
      return h.result;
    });

    await h.run();

    expect(h.worker).toHaveBeenCalledOnce();
    expect(h.appendUsage).not.toHaveBeenCalled();
  });

  it("does not send incomplete usage to Pi", async () => {
    const h = setup("observer");
    h.worker.mockImplementationOnce(async ({ onUsage }: { onUsage: WorkerUsageCallback }) => {
      const message = { ...billedMessage("no-cost", "stop"), usage: { ...chargedUsage } };
      // A custom provider can emit an incomplete runtime payload.
      Reflect.deleteProperty(message.usage, "cost");
      onUsage(callUsage, message);
      return h.result;
    });

    await h.run();

    expect(h.worker).toHaveBeenCalledOnce();
    expect(h.appendUsage).not.toHaveBeenCalled();
  });
});

describe("stage entry attribution", () => {
  it("attaches the producing model, thinking and usage to an observation entry", async () => {
    runObserverSpy.mockImplementation(async ({ onUsage }: { onUsage?: WorkerUsageCallback }) => {
      onUsage?.(callUsage, billedMessage("diag-model", "stop"));
      return {
        observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] })],
      };
    });
    const entries = [rawMessage("raw-1", "x".repeat(2000))];
    const runtime = makeRuntime();
    const generation = runtime.captureGeneration("test-session");
    const appendEntry = vi.fn();

    await withDebugLogContext({ enabled: true }, () =>
      runObserverStage({ appendEntry } as any, runtime, ctxWith(entries), generation, async () =>
        resolvedModel(),
      ),
    );

    const appended = appendEntry.mock.calls[0];
    if (!appended) throw new Error("observer did not append an entry");
    const [customType, data] = appended as [string, Record<string, unknown>];
    expect(customType).toBe(OM_OBSERVATIONS_RECORDED);
    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("low");
    expect(data.usage).toEqual({
      calls: 1,
      failedCalls: 0,
      durationMs: 987_654_321,
      input: 11,
      output: 7,
      cacheRead: 3,
      cacheWrite: 2,
      modelsTried: ["diag-provider/diag-model"],
    });

    const workerArgs = runObserverSpy.mock.calls[0]?.[0];
    expect(JSON.stringify(workerArgs)).not.toContain("failedCalls");
    expect(JSON.stringify(workerArgs)).not.toContain("987654321");

    flushDebugLog();
    const events = debugEvents();
    expect(events.find((event) => event.event === "model.resolved")?.data).toMatchObject({
      stage: "observer",
      model: "diag-provider/diag-model",
    });
    expect(events.find((event) => event.event === "observer.start")?.data).toMatchObject({
      model: "diag-provider/diag-model",
      thinking: "low",
    });
    expect(events.find((event) => event.event === "worker.usage")?.data).toMatchObject({
      stage: "observer",
      usage: { calls: 1, input: 11 },
    });
    expect(events.find((event) => event.event === "observer.records")?.data).toMatchObject({
      model: "diag-provider/diag-model",
      thinking: "low",
      usage: { calls: 1, input: 11 },
    });
  });

  it("attributes an entry to the successful fallback run, not the failed attempt", async () => {
    const failedUsage: WorkerCallUsage = {
      input: 5,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      durationMs: 4,
      failed: true,
    };
    let run = 0;
    runObserverSpy.mockImplementation(async (args: any) => {
      run += 1;
      if (run === 1) {
        args.onUsage?.(failedUsage, billedMessage("failed-model", "error"));
        throw new Error("transient provider failure");
      }
      args.onUsage?.(callUsage, billedMessage("fallback-model", "stop"));
      return {
        observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] })],
      };
    });
    const entries = [rawMessage("raw-1", "x".repeat(2000))];
    const runtime = makeRuntime();
    const generation = runtime.captureGeneration("test-session");
    const appendEntry = vi.fn();
    const appendUsage = vi.fn();
    const pi = createExtensionApiDouble();
    pi.appendUsage = appendUsage;
    pi.appendEntry = appendEntry;
    let resolution = 0;
    const resolve = async () => {
      resolution += 1;
      return resolution === 1 ? resolvedModel("failed-provider", "failed-model") : resolvedModel();
    };

    await withDebugLogContext({ enabled: true }, () =>
      runObserverStage(pi, runtime, ctxWith(entries), generation, resolve),
    );

    expect(appendUsage.mock.calls).toEqual([
      [
        {
          kind: "blackhole-observer",
          provider: "openrouter",
          model: "failed-model-routed",
          usage: chargedUsage,
        },
      ],
      [
        {
          kind: "blackhole-observer",
          provider: "openrouter",
          model: "fallback-model-routed",
          usage: chargedUsage,
        },
      ],
    ]);

    const appended = appendEntry.mock.calls[0];
    if (!appended) throw new Error("observer did not append an entry");
    const [, data] = appended as [string, Record<string, unknown>];
    // The entry belongs to the run that produced it: the failed attempt's
    // call and model stay in the stage summary, out of the memory record.
    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.usage).toEqual({
      calls: 1,
      failedCalls: 0,
      durationMs: 987_654_321,
      input: 11,
      output: 7,
      cacheRead: 3,
      cacheWrite: 2,
      modelsTried: ["diag-provider/diag-model"],
    });

    flushDebugLog();
    const summary = debugEvents().find((event) => event.event === "worker.usage");
    expect(summary?.data).toMatchObject({
      stage: "observer",
      usage: {
        calls: 2,
        failedCalls: 1,
        input: 16,
        modelsTried: ["failed-provider/failed-model", "diag-provider/diag-model"],
      },
    });
  });

  it("logs a stage usage summary for a run that records no entry", async () => {
    runObserverSpy.mockImplementation(async ({ onUsage }: { onUsage?: WorkerUsageCallback }) => {
      onUsage?.(callUsage, billedMessage("diag-model", "stop"));
      return { observations: [], emptyReason: { kind: "tool_not_called" } };
    });
    const entries = [rawMessage("raw-1", "x".repeat(2000))];
    const runtime = makeRuntime();
    const generation = runtime.captureGeneration("test-session");
    const appendEntry = vi.fn();

    await withDebugLogContext({ enabled: true }, () =>
      runObserverStage({ appendEntry } as any, runtime, ctxWith(entries), generation, async () =>
        resolvedModel(),
      ),
    );

    expect(appendEntry).not.toHaveBeenCalled();
    flushDebugLog();
    const events = debugEvents();
    expect(events.find((event) => event.event === "worker.usage")?.data).toMatchObject({
      stage: "observer",
      usage: { calls: 1, input: 11, output: 7, modelsTried: ["diag-provider/diag-model"] },
    });
    expect(events.find((event) => event.event === "observer.empty")?.data).toMatchObject({
      model: "diag-provider/diag-model",
      thinking: "low",
      usage: { calls: 1, input: 11 },
    });
  });

  it("attaches the producing model, thinking and usage to a reflection entry", async () => {
    runReflectorSpy.mockImplementation(async ({ onUsage }: { onUsage?: WorkerUsageCallback }) => {
      onUsage?.(callUsage, billedMessage("diag-model", "stop"));
      return { reflections: [reflection("bbbbbbbbbbbb", ["aaaaaaaaaaaa"])] };
    });
    const prior = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
    const entries = [
      rawMessage("raw-1", "x".repeat(2000)),
      observationsRecordedEntry(
        "marker-1",
        { observations: [prior], coversUpToId: "raw-1" },
        {
          data: {
            observations: [prior],
            coversUpToId: "raw-1",
            model: "leaky-provider/leaky-model",
            thinking: "leaky-thinking",
            usage,
          },
        },
      ),
    ];
    const runtime = makeRuntime();
    const generation = runtime.captureGeneration("test-session");
    const appendEntry = vi.fn();

    await withDebugLogContext({ enabled: true }, () =>
      runReflectorStage({ appendEntry } as any, runtime, ctxWith(entries), generation, async () =>
        resolvedModel(),
      ),
    );

    const appended = appendEntry.mock.calls[0];
    if (!appended) throw new Error("reflector did not append an entry");
    const [customType, data] = appended as [string, Record<string, unknown>];
    expect(customType).toBe(OM_REFLECTIONS_RECORDED);
    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("low");
    expect(data.usage).toMatchObject({ calls: 1, input: 11, failedCalls: 0 });

    const workerArgs = runReflectorSpy.mock.calls[0]?.[0];
    expect(JSON.stringify(workerArgs)).not.toContain("leaky-thinking");
    expect(JSON.stringify(workerArgs)).not.toContain("failedCalls");
    expect(JSON.stringify(workerArgs)).not.toContain("987654321");

    flushDebugLog();
    const events = debugEvents();
    expect(events.find((event) => event.event === "model.resolved")?.data).toMatchObject({
      stage: "reflector",
      model: "diag-provider/diag-model",
    });
    expect(events.find((event) => event.event === "reflector.start")?.data).toMatchObject({
      model: "diag-provider/diag-model",
      thinking: "low",
    });
    expect(events.find((event) => event.event === "reflector.records")?.data).toMatchObject({
      model: "diag-provider/diag-model",
      thinking: "low",
      usage: { calls: 1, input: 11 },
    });
  });

  it("attaches the producing model, thinking and usage to a drop entry", async () => {
    runDropperSpy.mockImplementation(async ({ onUsage }: { onUsage?: WorkerUsageCallback }) => {
      onUsage?.(callUsage, billedMessage("diag-model", "stop"));
      return ["aaaaaaaaaaaa"];
    });
    const prior = observation("aaaaaaaaaaaa", {
      sourceEntryIds: ["raw-1"],
      relevance: "low",
    });
    const entries = [
      rawMessage("raw-1", "x".repeat(2000)),
      observationsRecordedEntry(
        "marker-1",
        { observations: [prior], coversUpToId: "raw-1" },
        {
          data: {
            observations: [prior],
            coversUpToId: "raw-1",
            model: "leaky-provider/leaky-model",
            thinking: "leaky-thinking",
            usage,
          },
        },
      ),
    ];
    const runtime = makeRuntime();
    const generation = runtime.captureGeneration("test-session");
    const appendEntry = vi.fn();

    await withDebugLogContext({ enabled: true }, () =>
      runDropperStage(
        { appendEntry } as any,
        runtime,
        ctxWith(entries),
        generation,
        async () => resolvedModel(),
        [],
        undefined,
      ),
    );

    const appended = appendEntry.mock.calls[0];
    if (!appended) throw new Error("dropper did not append an entry");
    const [customType, data] = appended as [string, Record<string, unknown>];
    expect(customType).toBe(OM_OBSERVATIONS_DROPPED);
    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("low");
    expect(data.usage).toMatchObject({ calls: 1, input: 11, failedCalls: 0 });

    const workerArgs = runDropperSpy.mock.calls[0]?.[0];
    expect(JSON.stringify(workerArgs)).not.toContain("leaky-thinking");
    expect(JSON.stringify(workerArgs)).not.toContain("failedCalls");

    flushDebugLog();
    const events = debugEvents();
    expect(events.find((event) => event.event === "model.resolved")?.data).toMatchObject({
      stage: "dropper",
      model: "diag-provider/diag-model",
    });
    expect(events.find((event) => event.event === "dropper.start")?.data).toMatchObject({
      model: "diag-provider/diag-model",
      thinking: "low",
    });
    expect(events.find((event) => event.event === "dropper.records")?.data).toMatchObject({
      model: "diag-provider/diag-model",
      thinking: "low",
      usage: { calls: 1, input: 11 },
    });
  });
});
