import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ADAPTIVE_MODEL_ID, FUSION_MODEL_ID } from "../shared/catalog.js";
import {
  buildDevinCatalogIndex,
  formatContextWindow,
  parseFusionNativeModelId,
  resolveFusionPairing,
  type DevinCliModelsOutput,
} from "./models.js";

const SAMPLE_CLI_MODELS: DevinCliModelsOutput = {
  families: [
    {
      family_uid: "Adaptive",
      family_label: "Adaptive",
      variants: [
        {
          model_uid: "adaptive",
          label: "Adaptive",
          description: "Automatically balances quality and cost",
          cost_summary: "$0.5 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output",
        },
      ],
    },
    {
      family_uid: "swe-2-1",
      family_label: "SWE-2.1",
      variants: [
        { model_uid: "swe-2-1-medium", label: "SWE-2.1 Medium", max_context_tokens: 262144, cost_tier: "Free" },
        { model_uid: "swe-2-1", label: "SWE-2.1", max_context_tokens: 262144, cost_tier: "Free" },
        { model_uid: "swe-2-1-low", label: "SWE-2.1 Low", max_context_tokens: 262144, cost_tier: "Free" },
        { model_uid: "swe-2-1-high", label: "SWE-2.1 High", max_context_tokens: 262144, cost_tier: "Free" },
        { model_uid: "swe-2-1-xhigh", label: "SWE-2.1 XHigh", max_context_tokens: 262144, cost_tier: "Free" },
        { model_uid: "swe-2-1-max", label: "SWE-2.1 Max", max_context_tokens: 262144, cost_tier: "Free" },
        {
          model_uid: "swe-2-1-medium-lightning",
          label: "SWE-2.1 Ultrafast Medium",
          max_context_tokens: 262144,
          cost_tier: "High cost",
          cost_summary: "$5 / 1M Input · $0.5 / 1M Cached input · $25 / 1M Output",
        },
      ],
    },
    {
      family_uid: "gpt-6-2-astra",
      family_label: "GPT-6.2 Astra",
      variants: [
        {
          model_uid: "gpt-6-2-astra-medium",
          label: "GPT-6.2 Astra Medium Thinking",
          max_context_tokens: 1050000,
          cost_tier: "High cost",
          cost_summary: "$8 / 1M Input · $0.4 / 1M Cached input · $40 / 1M Output",
        },
        { model_uid: "gpt-6-2-astra-low", label: "GPT-6.2 Astra Low Thinking" },
        { model_uid: "gpt-6-2-astra-high", label: "GPT-6.2 Astra High Thinking" },
        { model_uid: "gpt-6-2-astra-xhigh", label: "GPT-6.2 Astra XHigh Thinking" },
        { model_uid: "gpt-6-2-astra-max", label: "GPT-6.2 Astra Max Thinking" },
        {
          model_uid: "gpt-6-2-astra-max-priority",
          label: "GPT-6.2 Astra Max Thinking Fast",
          cost_summary: "$16 / 1M Input · $0.8 / 1M Cached input · $80 / 1M Output",
        },
      ],
    },
    {
      family_uid: "glm-5.2",
      family_label: "GLM-5.2",
      variants: [
        { model_uid: "glm-5-2", label: "GLM-5.2 High", max_context_tokens: 200000, cost_tier: "Low cost" },
        { model_uid: "glm-5-2-none", label: "GLM-5.2 None", max_context_tokens: 200000 },
        { model_uid: "glm-5-2-max", label: "GLM-5.2 Max", max_context_tokens: 200000 },
        { model_uid: "glm-5-2-1m", label: "GLM-5.2 High 1M", max_context_tokens: 1000000 },
        { model_uid: "glm-5-2-none-1m", label: "GLM-5.2 None 1M", max_context_tokens: 1000000 },
        { model_uid: "glm-5-2-max-1m", label: "GLM-5.2 Max 1M", max_context_tokens: 1000000 },
      ],
    },
    {
      family_uid: "swe-1.7",
      family_label: "SWE-1.7",
      variants: [
        { model_uid: "swe-1-7", label: "SWE-1.7", max_context_tokens: 262000 },
        { model_uid: "swe-1-7-medium", label: "SWE-1.7 Medium", max_context_tokens: 262000 },
      ],
    },
    {
      family_uid: "gemini-4-neon",
      family_label: "Gemini 4 Neon",
      variants: [
        { model_uid: "gemini-4-neon-high", label: "Gemini 4 Neon High", max_context_tokens: 1048576 },
      ],
    },
    {
      family_uid: "fusion",
      family_label: "Fusion",
      variants: [
        {
          model_uid: "fusion-gpt-6-2-astra-low-sidekick-claude-haiku-5-5-medium",
          label: "Fusion (GPT-6.2 Astra Low Thinking + Claude Haiku 5.5 Medium)",
        },
        {
          model_uid: "fusion-gpt-6-2-astra-medium-sidekick-claude-haiku-5-5-medium",
          label: "Fusion (GPT-6.2 Astra Medium Thinking + Claude Haiku 5.5 Medium)",
        },
        {
          model_uid: "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
          label: "Fusion (GPT-6.2 Astra High Thinking + Claude Haiku 5.5 Medium)",
          cost_tier: "High cost",
          cost_summary:
            "$8 / 1M Input · $0.4 / 1M Cached input · $40 / 1M Output · Sidekick: $0.1 / 1M Input · $0.01 / 1M Cached input · $0.5 / 1M Output",
        },
        {
          model_uid: "fusion-gpt-6-2-astra-xhigh-sidekick-claude-haiku-5-5-medium",
          label: "Fusion (GPT-6.2 Astra XHigh Thinking + Claude Haiku 5.5 Medium)",
        },
        {
          model_uid: "fusion-gpt-6-2-astra-max-sidekick-claude-haiku-5-5-medium",
          label: "Fusion (GPT-6.2 Astra Max Thinking + Claude Haiku 5.5 Medium)",
        },
        {
          model_uid: "fusion-gpt-6-2-astra-high-fast-sidekick-claude-haiku-5-5-medium",
          label: "Fusion (GPT-6.2 Astra High Thinking Fast + Claude Haiku 5.5 Medium)",
          cost_summary:
            "$16 / 1M Input · $0.8 / 1M Cached input · $80 / 1M Output · Sidekick: $0.1 / 1M Input · $0.01 / 1M Cached input · $0.5 / 1M Output",
        },
        {
          model_uid: "fusion-gpt-6-2-astra-high-sidekick-swe-2-medium",
          label: "Fusion (GPT-6.2 Astra High Thinking + SWE-2 Medium)",
          cost_summary: "$8 / 1M Input · $0.4 / 1M Cached input · $40 / 1M Output · Sidekick: Free",
        },
        {
          model_uid: "fusion-gemini-4-neon-high-sidekick-swe-2-medium",
          label: "Fusion (Gemini 4 Neon High + SWE-2 Medium)",
        },
      ],
    },
  ],
};

const SAMPLE_ACP_MODELS = [
  { id: "adaptive", label: "Adaptive" },
  { id: "swe-2-1-medium", label: "SWE-2.1" },
  { id: "gpt-6-2-astra-medium", label: "GPT-6.2 Astra" },
  { id: "glm-5-2", label: "GLM-5.2 High" },
  { id: "glm-5-2-1m", label: "GLM-5.2 High 1M" },
  { id: "swe-1-7-medium", label: "SWE-1.7" },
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

describe("buildDevinCatalogIndex", () => {
  it("collapses Fusion models into one clean entry and extracts exact per-model efforts", () => {
    const index = buildDevinCatalogIndex({
      acpModels: SAMPLE_ACP_MODELS,
      acpDefaultModel: "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
      cliModels: SAMPLE_CLI_MODELS,
    });

    assert.equal(index.defaultModelId, FUSION_MODEL_ID);
    assert.deepEqual(
      index.paseoModels.map((m) => m.id),
      [
        ADAPTIVE_MODEL_ID,
        FUSION_MODEL_ID,
        "swe-2-1-medium",
        "gpt-6-2-astra-medium",
        "glm-5-2",
        "glm-5-2-1m",
        "swe-1-7-medium",
      ],
    );

    const adaptive = index.paseoModels.find((m) => m.id === ADAPTIVE_MODEL_ID);
    assert.deepEqual(adaptive?.thinkingOptions, []);

    const astra = index.paseoModels.find((m) => m.id === "gpt-6-2-astra-medium");
    assert.deepEqual(
      astra?.thinkingOptions?.map((t) => t.id),
      ["low", "medium", "high", "xhigh", "max"],
    );
    assert.equal(astra?.defaultThinkingOptionId, "medium");

    const glm = index.paseoModels.find((m) => m.id === "glm-5-2");
    assert.equal(glm?.label, "GLM-5.2");
    assert.deepEqual(
      glm?.thinkingOptions?.map((t) => t.id),
      ["none", "high", "max"],
    );
    assert.equal(glm?.defaultThinkingOptionId, "high");

    const swe17 = index.paseoModels.find((m) => m.id === "swe-1-7-medium");
    assert.deepEqual(
      swe17?.thinkingOptions?.map((t) => t.id),
      ["medium", "max"],
    );
  });

  it("extracts Fusion leads, sidekicks, fast mode availability, and fixed-effort leads", () => {
    const index = buildDevinCatalogIndex({
      acpModels: SAMPLE_ACP_MODELS,
      acpDefaultModel: "fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium",
      cliModels: SAMPLE_CLI_MODELS,
    });

    const fusion = index.uiCatalog.fusion;
    assert.ok(fusion);
    assert.equal(fusion.defaultLeadId, "gpt-6-2-astra");
    assert.equal(fusion.defaultSidekickId, "claude-haiku-5-5-medium");

    const astraLead = fusion.leads.find((l) => l.id === "gpt-6-2-astra");
    assert.deepEqual(
      astraLead?.efforts.map((e) => e.id),
      ["low", "medium", "high", "xhigh", "max"],
    );

    const neonLead = fusion.leads.find((l) => l.id === "gemini-4-neon");
    assert.deepEqual(neonLead?.efforts, []);
    assert.equal(neonLead?.fixedEffortLabel, "High");

    const haikuPairing = resolveFusionPairing(index, "gpt-6-2-astra", "claude-haiku-5-5-medium");
    assert.equal(haikuPairing?.supportsFast, true);
    assert.equal(haikuPairing?.standardCostTier, "High cost");
    assert.ok(haikuPairing?.fastCostSummary?.includes("$16 / 1M"));

    const sweSingle = index.singleById.get("swe-2-1-medium");
    assert.equal(sweSingle?.costTier, "Free");
    assert.equal(sweSingle?.fastCostTier, "High cost");

    const swePairing = resolveFusionPairing(index, "gpt-6-2-astra", "swe-2-medium");
    assert.equal(swePairing?.supportsFast, false);
  });

  it("strips baked-in default effort words from multi-effort single model labels", () => {
    const index = buildDevinCatalogIndex({
      acpModels: [
        { id: "swe-2-1-medium", label: "SWE-2.1 Medium" },
        { id: "gpt-6-2-astra-medium", label: "GPT-6.2 Astra Medium Thinking" },
        { id: "glm-5-2-1m", label: "GLM-5.2 High 1M" },
        { id: "gemini-4-neon-high", label: "Gemini 4 Neon High" },
      ],
      acpDefaultModel: "swe-2-1-medium",
      cliModels: SAMPLE_CLI_MODELS,
    });

    assert.equal(index.singleById.get("swe-2-1-medium")?.label, "SWE-2.1");
    assert.equal(index.singleById.get("gpt-6-2-astra-medium")?.label, "GPT-6.2 Astra");
    assert.equal(index.singleById.get("glm-5-2-1m")?.label, "GLM-5.2 1M");
    // Fixed single-effort models keep their effort suffix since effort is not selectable.
    assert.equal(index.singleById.get("gemini-4-neon-high")?.label, "Gemini 4 Neon High");
  });

  it("parses native Fusion IDs and formats context windows", () => {
    assert.deepEqual(
      parseFusionNativeModelId("fusion-gpt-6-2-astra-high-sidekick-claude-haiku-5-5-medium"),
      {
        leadId: "gpt-6-2-astra",
        leadEffort: "high",
        sidekickId: "claude-haiku-5-5-medium",
      },
    );
    assert.equal(formatContextWindow(1000000), "1M");
    assert.equal(formatContextWindow(1048576), "1M");
    assert.equal(formatContextWindow(1050000), "1.05M");
    assert.equal(formatContextWindow(262144), "262K");
  });
});
