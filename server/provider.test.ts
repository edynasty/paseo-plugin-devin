import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AcpConfigureContext } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConfigState,
  ProviderConnection,
  ProviderEvent,
} from "@getpaseo/plugin/server/provider";
import {
  FUSION_MODEL_ID,
  OPTION_FUSION_LEAD,
  OPTION_FUSION_SIDEKICK,
  OPTION_SPEED,
} from "../shared/catalog.js";
import { buildPricingIndex, type SessionCostSnapshot } from "./cost.js";
import type { DevinCatalogIndex } from "./models.js";
import { createDevinTransformer, wrapConnectionWithCostTracking } from "./provider.js";

function createFakeAcpSession() {
  const models = [
    { id: "adaptive", label: "Adaptive" },
    { id: "gpt-6-2-astra-medium", label: "GPT-6.2 Astra" },
    {
      id: "fusion-gpt-6-2-astra-high-sidekick-swe-2-medium",
      label: "Fusion (GPT-6.2 Astra High Thinking + SWE-2 Medium)",
    },
    {
      id: "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
      label: "Fusion (GPT-6.2 Astra High Thinking + Claude Haiku 5.5 Medium)",
    },
    {
      id: "fusion-gemini-4-neon-high-sidekick-swe-2-medium",
      label: "Fusion (Gemini 4 Neon High + SWE-2 Medium)",
    },
  ];

  const state: {
    model: string;
    thought_level?: string;
    speed?: string;
    calls: Array<[string, string | boolean]>;
  } = {
    model: "fusion-gpt-6-2-astra-high-sidekick-swe-2-medium",
    thought_level: "high",
    speed: "standard",
    calls: [],
  };

  function thinkingFor(modelId: string) {
    if (modelId === "adaptive" || modelId.includes("gemini-4-neon")) return [];
    return [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "XHigh" },
      { id: "max", label: "Max" },
    ];
  }

  function hasSpeed(modelId: string) {
    return modelId !== "adaptive" && !modelId.includes("gemini-4-neon");
  }

  const context: AcpConfigureContext = {
    sessionId: "sess-1",
    request: async () => null,
    catalog: () => ({
      models,
      modes: [{ id: "accept-edits", label: "Code" }],
      thinkingOptions: thinkingFor(state.model),
      defaultModel: state.model,
      defaultThinkingOption: state.thought_level,
    }),
    apply: async () => undefined,
    config: {
      read: async () => ({
        model: state.model,
        ...(state.thought_level ? { thought_level: state.thought_level } : {}),
        ...(state.speed ? { speed: state.speed } : {}),
      }),
      set: async (id, value) => {
        state.calls.push([id, value as string | boolean]);
        if (id === "model" && typeof value === "string") {
          state.model = value;
          // Mirror real Devin ACP: switching model resets thought_level & speed to defaults.
          const thinking = thinkingFor(value);
          state.thought_level = thinking.length > 0 ? "high" : undefined;
          state.speed = hasSpeed(value) ? "standard" : undefined;
        } else if (id === "thought_level" && typeof value === "string") {
          state.thought_level = value;
        } else if (id === "speed" && typeof value === "string") {
          state.speed = value;
        }
      },
    },
  };

  return { state, models, context };
}

describe("createDevinTransformer", () => {
  it("preserves thought_level and speed when changing Fusion sidekick or lead", async () => {
    let cachedIndex: DevinCatalogIndex | null = null;
    const transformer = createDevinTransformer({
      cliLoader: { load: async () => null, getCached: () => null },
      getIndex: () => cachedIndex,
      setIndex: (idx) => {
        cachedIndex = idx;
      },
      getLaunch: () => undefined,
    });

    const fake = createFakeAcpSession();
    // Simulate session.open setting model=fusion, thinking=max, speed=fast, sidekick=haiku
    assert.equal(
      await transformer.configure?.({ target: "model", value: FUSION_MODEL_ID }, fake.context),
      "handled",
    );
    assert.equal(
      await transformer.configure?.({ target: "thinking", value: "max" }, fake.context),
      "handled",
    );
    assert.equal(
      await transformer.configure?.(
        { target: "setting", id: OPTION_SPEED, value: "fast" },
        fake.context,
      ),
      "handled",
    );
    assert.equal(
      await transformer.configure?.(
        { target: "setting", id: OPTION_FUSION_SIDEKICK, value: "claude-haiku-5-5-medium" },
        fake.context,
      ),
      "handled",
    );

    assert.equal(
      fake.state.model,
      "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
    );
    assert.equal(fake.state.thought_level, "max");
    assert.equal(fake.state.speed, "fast");
  });

  it("rewrites native Fusion session config to virtual fusion model with Lead and Sidekick controls", () => {
    let cachedIndex: DevinCatalogIndex | null = null;
    const transformer = createDevinTransformer({
      cliLoader: { load: async () => null, getCached: () => null },
      getIndex: () => cachedIndex,
      setIndex: (idx) => {
        cachedIndex = idx;
      },
      getLaunch: () => undefined,
    });

    const fake = createFakeAcpSession();
    const rawState: ProviderConfigState = {
      model: "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
      mode: "accept-edits",
      thinkingOption: "max",
      models: fake.models,
      modes: [{ id: "accept-edits", label: "Code" }],
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "XHigh" },
        { id: "max", label: "Max" },
      ],
      settings: [
        {
          type: "select",
          id: "speed",
          label: "Speed",
          value: "fast",
          options: [
            { value: "standard", label: "Standard" },
            { value: "fast", label: "Fast" },
          ],
        },
      ],
    };

    const mapped = transformer.config?.(rawState, { sessionId: "sess-1" });
    assert.ok(mapped);
    assert.equal(mapped.model, FUSION_MODEL_ID);
    assert.equal(mapped.thinkingOption, "max");
    assert.deepEqual(
      mapped.settings?.map((s) => [s.id, s.value]),
      [
        [OPTION_FUSION_LEAD, "gpt-6-2-astra"],
        [OPTION_FUSION_SIDEKICK, "claude-haiku-5-5-medium"],
        [OPTION_SPEED, "fast"],
      ],
    );
  });

  it("ignores stale thinking and fusion settings cleanly on Adaptive without throwing", async () => {
    let cachedIndex: DevinCatalogIndex | null = null;
    const transformer = createDevinTransformer({
      cliLoader: { load: async () => null, getCached: () => null },
      getIndex: () => cachedIndex,
      setIndex: (idx) => {
        cachedIndex = idx;
      },
      getLaunch: () => undefined,
    });

    const fake = createFakeAcpSession();
    await fake.context.config.set("model", "adaptive");
    assert.equal(
      await transformer.configure?.({ target: "thinking", value: "max" }, fake.context),
      "handled",
    );
    assert.equal(
      await transformer.configure?.(
        { target: "setting", id: OPTION_SPEED, value: "fast" },
        fake.context,
      ),
      "handled",
    );
    assert.equal(
      await transformer.configure?.(
        { target: "setting", id: OPTION_FUSION_LEAD, value: "gpt-6-2-astra" },
        fake.context,
      ),
      "handled",
    );
    assert.equal(fake.state.model, "adaptive");
  });
});

describe("wrapConnectionWithCostTracking", () => {
  function createFakeConnection() {
    let listener: ((event: ProviderEvent) => void) | null = null;
    const connection: ProviderConnection = {
      version: 1,
      capabilities: ["prompt.message", "session.persistence"],
      async send() {},
      onEvent(fn) {
        listener = fn;
        return () => {
          listener = null;
        };
      },
      async close() {},
    };
    return {
      connection,
      emit(event: ProviderEvent) {
        listener?.(event);
      },
    };
  }

  it("injects totalCostUsd, session.metrics, and per-turn delta metrics from session snapshots", () => {
    const fake = createFakeConnection();
    const pricingIndex = buildPricingIndex(null);

    let currentSnapshot: SessionCostSnapshot = {
      totalCostUsd: 0.4,
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      messageCount: 1,
      allFree: false,
      hasKnownPricing: true,
      byModel: [
        {
          modelKey: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          inputTokens: 100_000,
          cachedInputTokens: 0,
          outputTokens: 0,
          messageCount: 1,
          costUsd: 0.4,
          isFree: false,
          priced: true,
        },
      ],
    };

    const wrapped = wrapConnectionWithCostTracking(fake.connection, {
      supportsSessionMetrics: true,
      getPricingIndex: () => pricingIndex,
      readSessionSnapshot: () => currentSnapshot,
    });

    assert.ok(wrapped.capabilities.includes("session.metrics"));

    const emitted: ProviderEvent[] = [];
    wrapped.onEvent((ev) => emitted.push(ev));

    fake.emit({
      type: "session.opened",
      sessionId: "paseo-1",
      capabilities: ["prompt.message"],
      restoration: "core",
      persistence: { version: 1, data: { sessionId: "devin-native-1" } },
      cwd: "/tmp",
    });

    const opened = emitted.find((e) => e.type === "session.opened");
    assert.ok(opened && opened.type === "session.opened");
    assert.ok(opened.capabilities.includes("session.metrics"));

    const initialMetrics = emitted.find((e) => e.type === "session.metrics");
    assert.ok(initialMetrics && initialMetrics.type === "session.metrics");
    assert.equal(initialMetrics.metrics[0].label, "Cost");
    assert.equal(initialMetrics.metrics[0].value, "$0.40");

    fake.emit({
      type: "session.turn",
      sessionId: "paseo-1",
      turnId: "turn-1",
      state: "started",
    });

    // Advance snapshot as turn finishes
    currentSnapshot = {
      totalCostUsd: 0.65,
      inputTokens: 150_000,
      cachedInputTokens: 50_000,
      outputTokens: 2_000,
      messageCount: 2,
      allFree: false,
      hasKnownPricing: true,
      byModel: [
        {
          modelKey: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          inputTokens: 150_000,
          cachedInputTokens: 50_000,
          outputTokens: 2_000,
          messageCount: 2,
          costUsd: 0.65,
          isFree: false,
          priced: true,
        },
      ],
    };

    fake.emit({
      type: "session.usage",
      sessionId: "paseo-1",
      turnId: "turn-1",
      usage: {
        contextWindowUsedTokens: 150_000,
        contextWindowMaxTokens: 1_000_000,
      },
    });

    const usageEvent = emitted.find((e) => e.type === "session.usage");
    assert.ok(usageEvent && usageEvent.type === "session.usage");
    assert.equal(usageEvent.usage.totalCostUsd, 0.65);

    fake.emit({
      type: "session.turn",
      sessionId: "paseo-1",
      turnId: "turn-1",
      state: "completed",
    });

    const completedTurn = emitted.find(
      (e) => e.type === "session.turn" && e.state === "completed",
    );
    assert.ok(completedTurn && completedTurn.type === "session.turn");
    assert.ok(completedTurn.metrics);
    assert.equal(completedTurn.metrics[0].label, "Cost");
    assert.equal(completedTurn.metrics[0].value, "$0.25");
  });

  it("estimates cost from ACP usage tokens when local DB has no session record (cloud fallback)", () => {
    const fake = createFakeConnection();
    const pricingIndex = buildPricingIndex({
      families: [
        {
          family_uid: "claude-opus-5-5",
          family_label: "Claude Opus 5.5",
          variants: [
            {
              model_uid: "claude-opus-5-5-high",
              label: "Claude Opus 5.5 High",
              cost_tier: "High cost",
              cost_summary: "$4 / 1M Input · $0.2 / 1M Cached input · $20 / 1M Output",
            },
          ],
        },
      ],
    });

    const wrapped = wrapConnectionWithCostTracking(fake.connection, {
      supportsSessionMetrics: false,
      getPricingIndex: () => pricingIndex,
      readSessionSnapshot: () => null,
    });

    assert.equal(wrapped.capabilities.includes("session.metrics"), false);

    const emitted: ProviderEvent[] = [];
    wrapped.onEvent((ev) => emitted.push(ev));

    fake.emit({
      type: "session.config",
      sessionId: "cloud-1",
      config: {
        model: "claude-opus-5-5-high",
        models: [],
        modes: [],
        thinkingOptions: [],
      },
    });

    fake.emit({
      type: "session.usage",
      sessionId: "cloud-1",
      turnId: "t1",
      usage: {
        inputTokens: 150_000,
        cachedInputTokens: 50_000, // 100K uncached ($0.40) + 50K cached ($0.01) + 10K out ($0.20) = $0.61
        outputTokens: 10_000,
      },
    });

    const usageEvent = emitted.find((e) => e.type === "session.usage");
    assert.ok(usageEvent && usageEvent.type === "session.usage");
    assert.equal(usageEvent.usage.totalCostUsd, 0.61);
    assert.equal(
      emitted.some((e) => e.type === "session.metrics"),
      false,
    );
  });
});
