/**
 * Runtime model resolution tests — fallback chain and stage-local failures.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { assertSafeTestAgentDir } from "./agent-dir-guard.js";

// Honor the vitest agent-dir isolation pin (tests/setup.ts) so the mocked
// host and the on-disk config resolve to the same place.
const testDir =
  process.env.PI_CODING_AGENT_DIR ?? join(tmpdir(), `pi-blackhole-runtime-test-${Date.now()}`);
assertSafeTestAgentDir(testDir);

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => testDir,
  estimateTokens: () => 250, // ~1 token per 4 chars
}));

// ── Helpers ────────────────────────────────────────────────────────────────

function writeConfig(data: unknown, filename = "pi-blackhole/pi-blackhole-config.json"): string {
  const dir = join(testDir, dirname(filename));
  mkdirSync(dir, { recursive: true });
  const path = join(testDir, filename);
  writeFileSync(path, JSON.stringify(data, null, 2));
  return path;
}

function makeModel(id: string, provider = "openrouter", overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
    ...overrides,
  };
}

type RegistryOptions = {
  requestBaseUrl?: string;
  providerBaseUrl?: string;
  env?: Record<string, string>;
};

function makeRegistry(models: ReturnType<typeof makeModel>[], options: RegistryOptions = {}) {
  return {
    models,
    find: vi.fn((p: string, id: string) => models.find((m) => m.provider === p && m.id === id)),
    hasConfiguredAuth: vi.fn(() => true),
    getApiKeyAndHeaders: vi.fn(async () => ({
      ok: true,
      apiKey: "sk-test",
      headers: undefined,
      ...(options.env ? { env: options.env } : {}),
      ...(options.requestBaseUrl ? { baseUrl: options.requestBaseUrl } : {}),
    })),
    getProviderAuth: vi.fn(async () =>
      options.providerBaseUrl ? { auth: { baseUrl: options.providerBaseUrl } } : undefined,
    ),
  };
}

beforeEach(() => {
  mkdirSync(testDir, { recursive: true });
});
afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
  vi.resetAllMocks();
});

// ── Tests ───────────────────────────────────────────────────────────────────

describe("Runtime.resolveModel — fallback chain", () => {
  it("forwards environment substitutions from model auth", async () => {
    writeConfig({
      observerModel: { provider: "cloudflare-workers-ai", id: "model" },
    });
    const model = makeModel("model", "cloudflare-workers-ai");
    const registry = makeRegistry([model], {
      env: { CLOUDFLARE_ACCOUNT_ID: "account-123" },
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "cloudflare-workers-ai", id: "model" },
    });

    expect(result).toMatchObject({
      ok: true,
      env: { CLOUDFLARE_ACCOUNT_ID: "account-123" },
    });
  });

  it("refreshes a stale ambient credential snapshot once", async () => {
    writeConfig({
      observerModel: { provider: "amazon-bedrock", id: "model" },
    });
    const model = makeModel("model", "amazon-bedrock");
    let configured = false;
    const registry = {
      ...makeRegistry([model]),
      hasConfiguredAuth: vi.fn(() => configured),
      getApiKeyAndHeaders: vi.fn(async () => ({ ok: true })),
      refresh: vi.fn(async () => {
        configured = true;
      }),
      isUsingOAuth: vi.fn(() => false),
    };
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "amazon-bedrock", id: "model" },
    });

    expect(result.ok).toBe(true);
    expect(registry.refresh).toHaveBeenCalledWith(
      expect.objectContaining({
        allowNetwork: false,
        providers: ["amazon-bedrock"],
      }),
    );
  });
  it("resolves primary stage model when available", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "primary-model:free" },
      observerFallbackModels: [{ provider: "openrouter", id: "fallback-model:free" }],
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const registry = makeRegistry([
      makeModel("primary-model:free", "openrouter"),
      makeModel("fallback-model:free", "openrouter"),
    ]);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary-model:free" },
      stageFallbacks: [{ provider: "openrouter", id: "fallback-model:free" }],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.id).toBe("primary-model:free");
    }
  });
  it("preserves a credential-resolved endpoint from provider auth on configured candidate", async () => {
    writeConfig({
      observerModel: {
        provider: "github-copilot",
        id: "gpt-5.6-luna",
      },
    });
    const model = makeModel("gpt-5.6-luna", "github-copilot", {
      baseUrl: "https://api.individual.githubcopilot.com",
    });
    const registry = makeRegistry([model], {
      providerBaseUrl: "https://api.enterprise.githubcopilot.com",
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: {
        provider: "github-copilot",
        id: "gpt-5.6-luna",
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.baseUrl).toBe("https://api.enterprise.githubcopilot.com");
    }
    expect(registry.getProviderAuth).toHaveBeenCalledWith("github-copilot");
  });

  it("falls back to provider auth for registries without request baseUrl", async () => {
    writeConfig({
      observerModel: {
        provider: "github-copilot",
        id: "failed-model",
      },
      sessionFallback: true,
    });
    const sessionModel = makeModel("session-model", "github-copilot", {
      baseUrl: "https://api.individual.githubcopilot.com",
    });
    const registry = makeRegistry([sessionModel], {
      providerBaseUrl: "https://api.enterprise.githubcopilot.com",
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const result = await runtime.resolveModel({
      model: sessionModel,
      modelRegistry: registry,
      hasUI: false,
      stageModel: {
        provider: "github-copilot",
        id: "failed-model",
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.baseUrl).toBe("https://api.enterprise.githubcopilot.com");
    }
    expect(registry.getProviderAuth).toHaveBeenCalledWith("github-copilot");
  });

  it("returns original model reference when resolved baseUrl equals model.baseUrl", async () => {
    writeConfig({
      observerModel: {
        provider: "github-copilot",
        id: "gpt-5.6-luna",
      },
    });
    const model = makeModel("gpt-5.6-luna", "github-copilot", {
      baseUrl: "https://api.enterprise.githubcopilot.com",
    });
    const registry = makeRegistry([model], {
      providerBaseUrl: "https://api.enterprise.githubcopilot.com",
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: {
        provider: "github-copilot",
        id: "gpt-5.6-luna",
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model).toBe(model);
    }
  });

  it("treats whitespace-only baseUrl from provider auth as absent", async () => {
    writeConfig({
      observerModel: {
        provider: "github-copilot",
        id: "gpt-5.6-luna",
      },
    });
    const model = makeModel("gpt-5.6-luna", "github-copilot", {
      baseUrl: "https://api.individual.githubcopilot.com",
    });
    const registry = makeRegistry([model], {
      providerBaseUrl: "  ",
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: {
        provider: "github-copilot",
        id: "gpt-5.6-luna",
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.baseUrl).toBe("https://api.individual.githubcopilot.com");
      expect(result.model).toBe(model);
    }
  });

  it("gracefully handles getProviderAuth throwing", async () => {
    writeConfig({
      observerModel: {
        provider: "github-copilot",
        id: "gpt-5.6-luna",
      },
    });
    const model = makeModel("gpt-5.6-luna", "github-copilot", {
      baseUrl: "https://api.individual.githubcopilot.com",
    });
    const registry = makeRegistry([model], {});
    registry.getProviderAuth = vi.fn(async () => {
      throw new Error("auth service down");
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: {
        provider: "github-copilot",
        id: "gpt-5.6-luna",
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.baseUrl).toBe("https://api.individual.githubcopilot.com");
      expect(result.model).toBe(model);
    }
  });

  it("skips a failed primary and uses its fallback", async () => {
    writeConfig({
      observerModel: {
        provider: "openrouter",
        id: "primary-model:free",
      },
      observerFallbackModels: [{ provider: "openrouter", id: "fallback-model:free" }],
    });

    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    runtime.skipFailedForCycle({ provider: "openrouter", id: "primary-model:free" });

    const registry = makeRegistry([
      makeModel("primary-model:free", "openrouter"),
      makeModel("fallback-model:free", "openrouter"),
    ]);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary-model:free" },
      stageFallbacks: [{ provider: "openrouter", id: "fallback-model:free" }],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.id).toBe("fallback-model:free");
    }
  });

  it("falls through to config.model when all stage models failed", async () => {
    writeConfig({
      observerModel: {
        provider: "openrouter",
        id: "primary:free",
      },
      observerFallbackModels: [{ provider: "openrouter", id: "fallback:free" }],
      model: { provider: "openrouter", id: "base:free" },
    });

    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    runtime.skipFailedForCycle({ provider: "openrouter", id: "primary:free" });
    runtime.skipFailedForCycle({ provider: "openrouter", id: "fallback:free" });

    const registry = makeRegistry([
      makeModel("primary:free", "openrouter"),
      makeModel("fallback:free", "openrouter"),
      makeModel("base:free", "openrouter"),
    ]);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary:free" },
      stageFallbacks: [{ provider: "openrouter", id: "fallback:free" }],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.id).toBe("base:free");
    }
  });

  it("falls through to session model when all candidates exhausted", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "primary:free" },
      sessionFallback: true,
    });

    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    runtime.skipFailedForCycle({ provider: "openrouter", id: "primary:free" });

    const registry = makeRegistry([
      makeModel("primary:free", "openrouter"),
      makeModel("session-model", "openrouter"),
    ]);

    const result = await runtime.resolveModel({
      model: makeModel("session-model", "openrouter"),
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary:free" },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.id).toBe("session-model");
    }
  });

  it("skips session model fallback when sessionFallback is false", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "primary:free" },
      sessionFallback: false,
    });

    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    runtime.skipFailedForCycle({ provider: "openrouter", id: "primary:free" });

    const registry = makeRegistry([makeModel("primary:free", "openrouter")]);

    const result = await runtime.resolveModel({
      model: makeModel("session-model", "openrouter"),
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary:free" },
    });

    // Should NOT fall through to session model — returns ok: false
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("sessionFallback disabled");
    }
  });

  it("skips the model that failed earlier in this stage", async () => {
    writeConfig({
      observerModel: {
        provider: "openrouter",
        id: "primary:free",
      },
      observerFallbackModels: [{ provider: "openrouter", id: "fallback:free" }],
    });

    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    // Simulate: primary model failed this cycle → tracked in-memory
    runtime.skipFailedForCycle({ provider: "openrouter", id: "primary:free" });

    const registry = makeRegistry([
      makeModel("primary:free", "openrouter"),
      makeModel("fallback:free", "openrouter"),
    ]);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary:free" },
      stageFallbacks: [{ provider: "openrouter", id: "fallback:free" }],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      // Should skip primary (in failedInCycle) and use fallback
      expect(result.model.id).toBe("fallback:free");
    }
  });
});

// ── Phase 9: Consolidation trigger guards ─────────────────────────────────

describe("Consolidation trigger — guards with new config keys", () => {
  function createConsolidationContext(configOverrides: Record<string, unknown> = {}) {
    let agentStartHandler: ((event: any, ctx: any) => void) | undefined;
    const pi = {
      on: vi.fn((name: string, cb: any) => {
        if (name === "agent_start") agentStartHandler = cb;
      }),
    };
    const launchConsolidationTask = vi.fn();
    let mockGeneration = 0;
    const mockController = new AbortController();
    const runtime = {
      ensureConfig: vi.fn(),
      isMemoryEnabled: vi.fn(() => configOverrides.memory !== false),
      noteSubagentMemorySkip: vi.fn(),
      resetInfoGate: vi.fn(),
      tryEmitInfo: vi.fn(),
      captureGeneration: vi.fn((identity: string | undefined) => ({
        generation: mockGeneration,
        sessionIdentity: identity,
        signal: mockController.signal,
      })),
      isGenerationActive: vi.fn(
        (gen: { generation: number; sessionIdentity: string | undefined; signal: AbortSignal }) =>
          gen.generation === mockGeneration && !gen.signal.aborted,
      ),
      startSession: vi.fn((identity: string | undefined) => {
        mockSessionIdentity = identity;
      }),
      resetNoticeGate: vi.fn(),
      dispose: vi.fn(() => {
        mockGeneration += 1;
        mockController.abort();
      }),
      config: {
        memory: true,
        observeAfterTokens: 1, // always due
        reflectAfterTokens: 999999, // never due
        compactAfterTokens: 1000,
        passive: false,
        noAutoCompact: false,
        debugLog: true,
        observerChunkMaxTokens: 10000,
        observerPreambleMaxTokens: 500,
        observationsPoolMaxTokens: 50000,
        reflectorInputMaxTokens: 10000,
        dropperInputMaxTokens: 10000,
        agentMaxTurns: 5,
        model: undefined,
        observerModel: undefined,
        observerFallbackModels: [],
        reflectorModel: undefined,
        reflectorFallbackModels: [],
        dropperModel: undefined,
        dropperFallbackModels: [],
        ...configOverrides,
      },
      consolidationInFlight: false,
      isConsolidationRetryGated: vi.fn(() => false),
      isConsolidationShutdownSuppressed: vi.fn(() => false),
      requestConsolidationRecheck: vi.fn(),
      cancelPendingConsolidationRecheck: vi.fn(),
      beginConsolidationShutdownSuppression: vi.fn(),
      launchConsolidationTask,
    };
    const ctx = {
      cwd: testDir,
      hasUI: false,
      sessionManager: {
        getBranch: vi.fn(() => [
          {
            id: "m1",
            type: "message",
            message: {
              role: "user",
              content: [{ type: "text", text: "x".repeat(1000) }],
            },
          },
          {
            id: "m2",
            type: "message",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "y".repeat(1000) }],
            },
          },
        ]),
        getSessionId: vi.fn(() => "test-session"),
      },
    };
    return {
      pi,
      runtime,
      ctx,
      agentStartHandler: () => agentStartHandler!({}, ctx),
    };
  }

  it("T38: memory:false skips consolidation even with sufficient tokens", async () => {
    const { pi, runtime, agentStartHandler } = createConsolidationContext({
      memory: false,
    });
    const { registerConsolidationTrigger } = await import("../src/om/consolidation.js");
    registerConsolidationTrigger(pi as any, runtime as any);

    agentStartHandler();

    expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
  });

  it("T39: memory:true + compaction:off runs consolidation", async () => {
    const { pi, runtime, agentStartHandler } = createConsolidationContext({
      memory: true,
      compaction: "off",
    });
    const { registerConsolidationTrigger } = await import("../src/om/consolidation.js");
    registerConsolidationTrigger(pi as any, runtime as any);

    agentStartHandler();

    expect(runtime.launchConsolidationTask).toHaveBeenCalled();
  });

  it("T40: passive:true (legacy, no new keys) blocks consolidation via legacy guard", async () => {
    const { pi, runtime, agentStartHandler } = createConsolidationContext({
      passive: true,
      compaction: undefined,
      compactionEngine: undefined,
    });
    const { registerConsolidationTrigger } = await import("../src/om/consolidation.js");
    registerConsolidationTrigger(pi as any, runtime as any);

    agentStartHandler();

    expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
  });
});

describe("Runtime — observer catch-up rechecks", () => {
  it.each([false, true])(
    "drains using the latest trigger when remembered: %s",
    async (remember) => {
      const { Runtime } = await import("../src/om/runtime.js");
      const runtime = new Runtime();
      const generation = runtime.captureGeneration("owner");
      const latest = vi.fn<(drain?: boolean) => void>();
      const resume = vi.fn<(drain: boolean) => void>();

      await runtime.launchConsolidationTask({ hasUI: false }, "owner", async () => {
        if (remember) runtime.requestConsolidationRecheck(generation, latest);
        runtime.requestObserverCatchUp(generation, resume);
      });

      expect({ latest: latest.mock.calls, resume: resume.mock.calls }).toEqual({
        latest: remember ? [[true]] : [],
        resume: remember ? [] : [[true]],
      });
    },
  );

  it.each(["ineligible trigger", "shutdown"] as const)(
    "does not drain after %s",
    async (reason) => {
      const { Runtime } = await import("../src/om/runtime.js");
      const runtime = new Runtime();
      const generation = runtime.captureGeneration("owner");
      const resume = vi.fn();

      await runtime.launchConsolidationTask({ hasUI: false }, "owner", async () => {
        if (reason === "ineligible trigger") runtime.cancelPendingConsolidationRecheck("owner");
        else runtime.beginConsolidationShutdownSuppression();
        runtime.requestObserverCatchUp(generation, resume);
      });

      expect(resume).not.toHaveBeenCalled();
    },
  );

  it("a stale catch-up request does not replace a current recheck", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.startSession("old");
    const stale = runtime.captureGeneration("old");
    runtime.startSession("new");
    const current = runtime.captureGeneration("new");
    const latest = vi.fn();

    await runtime.launchConsolidationTask({ hasUI: false }, "new", async () => {
      runtime.requestConsolidationRecheck(current, latest);
      runtime.requestObserverCatchUp(stale, vi.fn());
    });

    expect(latest).toHaveBeenCalledExactlyOnceWith();
  });
});

describe("Runtime — retry gating", () => {
  it("isConsolidationRetryGated returns false initially", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    expect(runtime.isConsolidationRetryGated()).toBe(false);
  });

  it("isConsolidationRetryGated returns true after markConsolidationError", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.markConsolidationError();
    expect(runtime.isConsolidationRetryGated()).toBe(true);
  });

  it("markConsolidationError also sets recorded error on Runtime state", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    expect(runtime.lastConsolidationErrorAt).toBeUndefined();
    runtime.markConsolidationError();
    expect(runtime.lastConsolidationErrorAt).toBeGreaterThan(0);
  });
});

describe("Runtime.resolveModel — resolution provenance", () => {
  it("returns the exact selected stage candidate config", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);
    const stageModel = {
      provider: "openrouter",
      id: "obs-primary:free",
    };

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: makeRegistry([makeModel(stageModel.id, stageModel.provider)]),
      hasUI: false,
      stageModel,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe("candidate");
      if (result.source === "candidate") expect(result.candidateConfig).toBe(stageModel);
    }
  });

  it("marks the base config model as a candidate", async () => {
    writeConfig({
      model: { provider: "openrouter", id: "base-fallback:free" },
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: makeRegistry([makeModel("base-fallback:free", "openrouter")]),
      hasUI: false,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe("candidate");
      if (result.source === "candidate") {
        expect(result.candidateConfig).toMatchObject({
          provider: "openrouter",
          id: "base-fallback:free",
        });
      }
    }
  });

  it("marks the session fallback without a candidate config", async () => {
    writeConfig({ sessionFallback: true });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);
    const sessionModel = makeModel("session-only", "openrouter");

    const result = await runtime.resolveModel({
      model: sessionModel,
      modelRegistry: makeRegistry([]),
      hasUI: false,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe("session");
      expect("candidateConfig" in result).toBe(false);
    }
  });
});

describe("Runtime — sessionFallback notification", () => {
  it("fires info notification when sessionFallback disabled and failed models exhausted the chain", async () => {
    writeConfig({
      observerModel: {
        provider: "openrouter",
        id: "primary:free",
      },
      sessionFallback: false,
    });

    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    // Simulate: primary model failed → added to failedInCycle
    runtime.skipFailedForCycle({ provider: "openrouter", id: "primary:free" });

    const notify = vi.fn();
    const registry = makeRegistry([]);

    const result = await runtime.resolveModel({
      model: makeModel("session-model", "openrouter"),
      modelRegistry: registry,
      hasUI: true,
      ui: { notify },
      stageModel: { provider: "openrouter", id: "primary:free" },
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("sessionFallback disabled");
    // Both fire: the resolve-time skip ("failed this cycle") has its own
    // per-run dedupe and never consumes the progress gate, so the terminal
    // "sessionFallback disabled" info still goes out via tryEmitInfo.
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0]).toEqual([expect.stringContaining("failed this cycle"), "info"]);
    expect(notify.mock.calls[1]).toEqual([
      expect.stringContaining("sessionFallback disabled"),
      "info",
    ]);
  });
});

describe("Runtime — model not found in registry (falls to next)", () => {
  it("skips candidate not found in registry, uses next available", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "nonexistent:free" },
      observerFallbackModels: [{ provider: "openrouter", id: "exists:free" }],
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const registry = makeRegistry([makeModel("exists:free", "openrouter")]);

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "nonexistent:free" },
      stageFallbacks: [{ provider: "openrouter", id: "exists:free" }],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.id).toBe("exists:free");
    }
  });
});

describe("Runtime.resolveModel — OAuth/ADC auth", () => {
  it("accepts stage candidate with hasConfiguredAuth=true and no static apiKey", async () => {
    writeConfig({
      observerModel: { provider: "vertex", id: "vertex-model" },
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const registry = {
      models: [makeModel("vertex-model", "vertex", { api: "google-vertex" })],
      find: vi.fn((p: string, id: string) => makeModel(id, p, { api: "google-vertex" })),
      hasConfiguredAuth: vi.fn(() => true),
      getApiKeyAndHeaders: vi.fn(async () => ({
        ok: true,
        apiKey: undefined,
        headers: undefined,
      })),
    };

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "vertex", id: "vertex-model" },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.id).toBe("vertex-model");
    }
    expect(result.apiKey).toBe(""); // type-safe default when no static key
  });

  it("accepts session model with hasConfiguredAuth=true and no static apiKey", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "primary:free" },
      sessionFallback: true,
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    // Skip the failed primary so resolution tries the session model.
    runtime.skipFailedForCycle({ provider: "openrouter", id: "primary:free" });

    const registry = {
      models: [makeModel("primary:free", "openrouter")],
      find: vi.fn((p: string, id: string) => makeModel(id, p)),
      hasConfiguredAuth: vi.fn(() => true),
      getApiKeyAndHeaders: vi.fn(async () => ({
        ok: true,
        apiKey: undefined,
        headers: undefined,
      })),
    };

    const result = await runtime.resolveModel({
      model: makeModel("session-model", "vertex", { api: "google-vertex" }),
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary:free" },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.id).toBe("session-model");
    }
    expect(result.apiKey).toBe("");
  });

  it("falls through candidate with no configured auth to next candidate", async () => {
    writeConfig({
      observerModel: { provider: "vertex", id: "vertex-no-auth" },
      observerFallbackModels: [{ provider: "openrouter", id: "openrouter-ok" }],
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const registry = {
      models: [
        makeModel("vertex-no-auth", "vertex", { api: "google-vertex" }),
        makeModel("openrouter-ok", "openrouter"),
      ],
      find: vi.fn((p: string, id: string) => {
        const m = makeModel(id, p);
        if (p === "vertex") m.api = "google-vertex";
        return m;
      }),
      hasConfiguredAuth: vi.fn((m: any) => m.provider === "openrouter"),
      getApiKeyAndHeaders: vi.fn(async () => ({
        ok: true,
        apiKey: "sk-test",
        headers: undefined,
      })),
    };

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "vertex", id: "vertex-no-auth" },
      stageFallbacks: [{ provider: "openrouter", id: "openrouter-ok" }],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.id).toBe("openrouter-ok");
    }
  });

  it("fails session model when it has no configured auth", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "primary:free" },
      sessionFallback: true,
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    // Skip the failed primary so resolution tries the session model.
    runtime.skipFailedForCycle({ provider: "openrouter", id: "primary:free" });

    const registry = {
      models: [makeModel("primary:free", "openrouter")],
      find: vi.fn((p: string, id: string) => makeModel(id, p)),
      hasConfiguredAuth: vi.fn(() => false),
      getApiKeyAndHeaders: vi.fn(async () => ({
        ok: true,
        apiKey: undefined,
        headers: undefined,
      })),
    };

    const result = await runtime.resolveModel({
      model: makeModel("session-model", "vertex", { api: "google-vertex" }),
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary:free" },
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("no auth");
  });

  it("rejects candidate when getApiKeyAndHeaders returns ok:false even if hasConfiguredAuth is true", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "primary:free" },
      sessionFallback: true,
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    const registry = makeRegistry([makeModel("primary:free", "openrouter")]);
    // Override: auth call fails — hasConfiguredAuth doesn't bypass ok:false
    registry.getApiKeyAndHeaders = vi.fn(async () => ({
      ok: false,
      error: "network error",
    }));
    registry.hasConfiguredAuth = vi.fn(() => true);

    const result = await runtime.resolveModel({
      model: makeModel("session-model", "openrouter"),
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary:free" },
    });

    // Candidate rejected (auth.ok:false), then session model also rejected (auth.ok:false)
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("no auth");
  });

  it("uses legacy behavior when registry has no hasConfiguredAuth (older pi versions)", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "primary:free" },
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);

    // Registry without hasConfiguredAuth (pre-0.80.x pi)
    const registry = makeRegistry([makeModel("primary:free", "openrouter")]);
    registry.hasConfiguredAuth = undefined;
    registry.getApiKeyAndHeaders = vi.fn(async () => ({
      ok: true,
      apiKey: "sk-legacy",
      headers: undefined,
    }));

    const result = await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "openrouter", id: "primary:free" },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.apiKey).toBe("sk-legacy");
    }
  });
});

describe("Runtime pipeline cursors", () => {
  it("starts with no cursors", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    expect(runtime.getCursor("observer")).toBeUndefined();
    expect(runtime.getCursor("reflector")).toBeUndefined();
    expect(runtime.getCursor("dropper")).toBeUndefined();
  });

  it("advances cursor and tracks state", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.advanceCursor("observer", "entry-1", "recorded");
    const cursor = runtime.getCursor("observer");
    expect(cursor).toBeDefined();
    expect(cursor!.entryId).toBe("entry-1");
    expect(cursor!.state).toBe("recorded");
  });

  it("progresses through states correctly", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    // Empty run advances cursor
    runtime.advanceCursor("observer", "entry-2", "empty");
    expect(runtime.getCursor("observer")!.state).toBe("empty");
    // Next run records output
    runtime.advanceCursor("observer", "entry-3", "recorded");
    expect(runtime.getCursor("observer")!.state).toBe("recorded");
    expect(runtime.getCursor("observer")!.entryId).toBe("entry-3");
  });

  it("skipped state is tracked", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.advanceCursor("dropper", "entry-4", "skipped");
    expect(runtime.getCursor("dropper")!.state).toBe("skipped");
  });

  it("each stage cursor is independent", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.advanceCursor("observer", "obs-1", "recorded");
    runtime.advanceCursor("reflector", "ref-1", "empty");
    runtime.advanceCursor("dropper", "drop-1", "skipped");
    expect(runtime.getCursor("observer")!.entryId).toBe("obs-1");
    expect(runtime.getCursor("reflector")!.entryId).toBe("ref-1");
    expect(runtime.getCursor("dropper")!.entryId).toBe("drop-1");
  });
});

it("loads cursors from pending state", async () => {
  const { Runtime } = await import("../src/om/runtime.js");
  // Pre-populate a pending file with cursors
  const pendingDir = join(testDir, "pi-blackhole");
  mkdirSync(pendingDir, { recursive: true });
  const pending = {
    cursors: {
      observer: { entryId: "obs-loaded", state: "recorded" },
      reflector: { entryId: "ref-loaded", state: "empty" },
    },
  };
  writeFileSync(join(pendingDir, "test-session-pending.json"), JSON.stringify(pending));

  const runtime = new Runtime();
  runtime.loadCursorsFromPending("test-session");
  expect(runtime.getCursor("observer")!.entryId).toBe("obs-loaded");
  expect(runtime.getCursor("observer")!.state).toBe("recorded");
  expect(runtime.getCursor("reflector")!.entryId).toBe("ref-loaded");
  expect(runtime.getCursor("reflector")!.state).toBe("empty");
  expect(runtime.getCursor("dropper")).toBeUndefined();
});

it("saves cursors to pending state", async () => {
  const { Runtime } = await import("../src/om/runtime.js");
  const runtime = new Runtime();
  runtime.advanceCursor("observer", "obs-save", "recorded");
  runtime.advanceCursor("dropper", "drop-save", "skipped");

  // Save cursors synchronously (test helper)
  runtime.saveCursorsToPending("test-session");

  // Read back from file
  const raw = JSON.parse(
    readFileSync(join(testDir, "pi-blackhole", "test-session-pending.json"), "utf-8"),
  );
  expect(raw.cursors.observer.entryId).toBe("obs-save");
  expect(raw.cursors.observer.state).toBe("recorded");
  expect(raw.cursors.dropper.entryId).toBe("drop-save");
  expect(raw.cursors.dropper.state).toBe("skipped");
  expect(raw.cursors.reflector).toBeUndefined();
});

it("cursor deletion is persisted across save/load", async () => {
  const { Runtime } = await import("../src/om/runtime.js");
  const runtime = new Runtime();
  runtime.advanceCursor("observer", "obs-keep", "recorded");
  runtime.advanceCursor("reflector", "ref-keep", "empty");
  runtime.advanceCursor("dropper", "drop-del", "skipped");
  runtime.saveCursorsToPending("test-session");

  // Simulate validateCursors: after a fork, dropper entryId no longer
  // exists in branch → cursor is deleted from in-memory map.
  delete (runtime as any).cursors.dropper;
  runtime.saveCursorsToPending("test-session");

  // Reload: deletion must be persisted - dropper should be absent.
  // Bug: writePendingCursors does { ...state.cursors, ...cursors }
  // which preserves deleted keys from the old state on disk.
  const fresh = new Runtime();
  fresh.loadCursorsFromPending("test-session");
  expect(fresh.getCursor("observer")!.entryId).toBe("obs-keep");
  expect(fresh.getCursor("reflector")!.entryId).toBe("ref-keep");
  expect(fresh.getCursor("dropper")).toBeUndefined();
});

it("handles corrupt pending file gracefully", async () => {
  const { Runtime } = await import("../src/om/runtime.js");
  const pendingDir = join(testDir, "pi-blackhole");
  mkdirSync(pendingDir, { recursive: true });
  writeFileSync(join(pendingDir, "test-session-pending.json"), "not valid json");

  const runtime = new Runtime();
  // Should not throw
  expect(() => runtime.loadCursorsFromPending("test-session")).not.toThrow();
  expect(runtime.getCursor("observer")).toBeUndefined();
});

it("handles missing pending file gracefully", async () => {
  const { Runtime } = await import("../src/om/runtime.js");
  const runtime = new Runtime();
  expect(() => runtime.loadCursorsFromPending("nonexistent-session")).not.toThrow();
  expect(runtime.getCursor("observer")).toBeUndefined();
});

describe("Runtime — per-run notice collection (warning spam gate)", () => {
  it("caps each summary label so one long notice cannot blow up the toast", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();
    const longText = `Observational memory: ${"y".repeat(200)}`;

    runtime.emitNotice(true, { notify }, "k-long", longText, "info");
    runtime.emitNotice(true, { notify }, "k-long", longText, "info");
    runtime.flushNoticeSummary(true, { notify });

    const [summary] = notify.mock.calls.at(-1)!;
    // The full 200-char text stays in the debug log; the toast carries at
    // most 120 chars of it plus the repeat count.
    expect(summary).not.toContain("y".repeat(200));
    expect(summary).toContain(`${"y".repeat(117)}... (×2)`);
  });

  it("announces a turn-cap skip distinctly from a failed model", async () => {
    writeConfig({ sessionFallback: true });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    // ensureConfig loads the file above; without it the Runtime keeps its
    // in-memory DEFAULTS and this test would silently exercise sessionFallback: false.
    runtime.ensureConfig(testDir);
    runtime.consolidationPhase = "observer";
    const notify = vi.fn();
    const candidate = { provider: "openrouter", id: "big:free" };
    const registry = makeRegistry([makeModel("big:free")]);

    // A turn cap is an input-size limit, not a broken model: the skip must say
    // so instead of reusing the generic failed-this-cycle text.
    runtime.skipFailedForCycle(candidate, "turn_cap");
    await runtime.resolveModel({
      model: undefined,
      modelRegistry: registry,
      hasUI: true,
      ui: { notify },
      stageModel: candidate,
    });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("turn cap");
    expect(notify.mock.calls[0][1]).toBe("info");
  });

  it("emits the first occurrence immediately, suppresses repeats, and summarizes at flush", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();
    const message = "Observational memory: observer model openrouter/missing not found";

    expect(
      runtime.emitNotice(true, { notify }, "notfound:openrouter/missing", message, "warning"),
    ).toBe(true);
    expect(
      runtime.emitNotice(true, { notify }, "notfound:openrouter/missing", message, "warning"),
    ).toBe(false);
    runtime.emitNotice(
      true,
      { notify },
      "failed:observer:stepfun/s",
      "Observational memory: observer skipping stepfun/s (failed this cycle)",
      "info",
    );

    // Two immediate emissions: the first occurrence of each distinct key.
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0]).toEqual([message, "warning"]);

    runtime.flushNoticeSummary(true, { notify });

    // One summary emission, deduped to one line per distinct key.
    expect(notify).toHaveBeenCalledTimes(3);
    const [summary, level] = notify.mock.calls[2];
    expect(level).toBe("warning");
    expect(summary).toContain("model openrouter/missing not found");
    expect(summary).toContain("(×2)");
    expect(summary).toContain("failed this cycle");
    expect(summary.split(";")).toHaveLength(2);
  });

  it("caps the number of distinct entries in the end-of-run summary", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();
    for (let i = 0; i < 8; i += 1) {
      runtime.emitNotice(true, { notify }, `k${i}`, `Observational memory: issue ${i}`, "warning");
    }

    runtime.flushNoticeSummary(true, { notify });

    const [summary] = notify.mock.calls.at(-1)!;
    expect(summary).toContain("more");
    // 5 named entries plus the "+N more" tail — never one line per occurrence.
    expect(summary.split(";").length).toBeLessThanOrEqual(6);
  });

  it("never notifies in headless (RPC) mode and clears without emitting", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();

    expect(runtime.emitNotice(false, { notify }, "k", "m", "warning")).toBe(false);
    runtime.flushNoticeSummary(false, { notify });

    expect(notify).not.toHaveBeenCalled();
  });

  it("resets the collection so the next run announces again", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();

    runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "warning");
    runtime.resetNoticeGate();

    expect(runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "warning")).toBe(
      true,
    );
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("does not let an info-level notice spend the info-toast gate", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();

    runtime.emitNotice(
      true,
      { notify },
      "failed:observer:stepfun/s",
      "Observational memory: observer skipping stepfun/s (failed this cycle)",
      "info",
    );

    // Resolve-time notices have their own per-run dedupe + end-of-run summary,
    // so they must not consume the progress-toast slot: the observer turn-cap
    // checkpoint (via tryEmitWorkerInfo) has to stay visible even when a
    // model skip notice fired first in the same run.
    expect(runtime.tryEmitInfo(true, { notify }, "Observational memory: progress")).toBe(true);
  });

  it("does not let a warning-level notice spend the info-toast gate", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();

    runtime.emitNotice(
      true,
      { notify },
      "notfound:openrouter/missing",
      "Observational memory: observer model openrouter/missing not found",
      "warning",
    );

    // The warning stays visible, but the routine progress toast (e.g. the
    // observer turn-cap checkpoint) must still be allowed through.
    expect(runtime.tryEmitInfo(true, { notify }, "Observational memory: progress")).toBe(true);
  });

  it("does not spend the info-toast gate on a suppressed repeat", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();

    runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "info");
    runtime.resetInfoGate();
    expect(runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "info")).toBe(
      false,
    );

    expect(runtime.tryEmitInfo(true, { notify }, "Observational memory: progress")).toBe(true);
  });

  it("flush drains only the summary and keeps per-run dedupe until reset", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();

    runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "info");
    runtime.flushNoticeSummary(true, { notify });
    expect(notify).toHaveBeenCalledTimes(2);

    // A pipeline straddling agent_end must not re-announce the same key.
    expect(runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "info")).toBe(
      false,
    );
    expect(notify).toHaveBeenCalledTimes(2);

    // agent_start re-opens the window for the next run.
    runtime.resetNoticeGate();
    expect(runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "info")).toBe(true);
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it("dedupes a not-found warning across resolve attempts in one run", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "nonexistent:free" },
      sessionFallback: false,
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);
    const notify = vi.fn();
    const ctx = {
      model: undefined,
      modelRegistry: makeRegistry([]),
      hasUI: true,
      ui: { notify },
      stageModel: { provider: "openrouter", id: "nonexistent:free" },
    };

    await runtime.resolveModel(ctx as any);
    await runtime.resolveModel(ctx as any);

    const notFound = notify.mock.calls.filter((call) => String(call[0]).includes("not found"));
    expect(notFound).toHaveLength(1);
  });

  it("emits a not-found warning once per stage, not once per run", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "nonexistent:free" },
      sessionFallback: false,
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);
    const notify = vi.fn();
    const base = {
      model: undefined,
      modelRegistry: makeRegistry([]),
      hasUI: true,
      ui: { notify },
      stageModel: { provider: "openrouter", id: "nonexistent:free" },
    };

    runtime.consolidationPhase = "observer";
    await runtime.resolveModel(base as any);
    runtime.consolidationPhase = "reflector";
    await runtime.resolveModel(base as any);

    const notFound = notify.mock.calls.filter((call) => String(call[0]).includes("not found"));
    expect(notFound).toHaveLength(2);
  });

  it("emits a no-auth warning once per stage, not once per run", async () => {
    writeConfig({
      observerModel: { provider: "openrouter", id: "m" },
      sessionFallback: false,
    });
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    runtime.ensureConfig(testDir);
    const notify = vi.fn();
    const registry: any = makeRegistry([makeModel("m")]);
    registry.hasConfiguredAuth = vi.fn(() => false);
    const base = {
      model: undefined,
      modelRegistry: registry,
      hasUI: true,
      ui: { notify },
      stageModel: { provider: "openrouter", id: "m" },
    };

    runtime.consolidationPhase = "observer";
    await runtime.resolveModel(base as any);
    runtime.consolidationPhase = "reflector";
    await runtime.resolveModel(base as any);

    const noAuth = notify.mock.calls.filter((call) => String(call[0]).includes("no auth"));
    expect(noAuth).toHaveLength(2);
  });

  it("says repeated only when a key actually repeated", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();
    try {
      runtime.emitNotice(true, { notify }, "a", "Observational memory: alpha", "info");
      runtime.emitNotice(true, { notify }, "b", "Observational memory: beta", "info");
      runtime.flushNoticeSummary(true, { notify });
      const [summary] = notify.mock.calls.at(-1)!;
      expect(String(summary)).toContain("2 notices this run");
      expect(String(summary)).not.toContain("repeated");
    } finally {
      notify.mockClear();
    }
  });

  it("says repeated when a key was seen more than once", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();
    try {
      runtime.emitNotice(true, { notify }, "a", "Observational memory: alpha", "info");
      runtime.emitNotice(true, { notify }, "a", "Observational memory: alpha", "info");
      runtime.emitNotice(true, { notify }, "b", "Observational memory: beta", "info");
      runtime.flushNoticeSummary(true, { notify });
      const [summary] = notify.mock.calls.at(-1)!;
      expect(String(summary)).toContain("repeated notices");
      expect(String(summary)).toContain("(×2)");
    } finally {
      notify.mockClear();
    }
  });

  it("re-opens notice dedupe on session change", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();
    try {
      runtime.startSession("session-a");
      expect(runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "info")).toBe(
        true,
      );
      runtime.startSession("session-b");
      expect(runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "info")).toBe(
        true,
      );
    } finally {
      notify.mockClear();
    }
  });

  it("keeps notice dedupe when the same session re-announces", async () => {
    const { Runtime } = await import("../src/om/runtime.js");
    const runtime = new Runtime();
    const notify = vi.fn();
    try {
      runtime.startSession("session-a");
      expect(runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "info")).toBe(
        true,
      );
      // Same id — e.g. a looped or nested launch re-announcing its session:
      // the collection must survive, so the repeat stays suppressed. An
      // unconditional resetNoticeGate() in startSession would re-emit here.
      runtime.startSession("session-a");
      expect(runtime.emitNotice(true, { notify }, "k", "Observational memory: x", "info")).toBe(
        false,
      );
    } finally {
      notify.mockClear();
    }
  });
});
