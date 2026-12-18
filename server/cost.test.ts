import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  aggregateSessionCostFromMessages,
  buildPricingIndex,
  buildSessionMetrics,
  buildTurnMetrics,
  diffSessionCostSnapshots,
  formatUsd,
  parsePrimaryPricingFromSummary,
  preloadNodeSqlite,
  readDevinSessionCostSnapshot,
  readDevinSessionCostSnapshotSync,
  resolveModelPricing,
} from "./cost.js";
import type { DevinCliModelsOutput } from "./models.js";

const SAMPLE_CLI_MODELS: DevinCliModelsOutput = {
  families: [
    {
      family_uid: "swe-2-1",
      family_label: "SWE-2.1",
      variants: [
        { model_uid: "swe-2-1-medium", label: "SWE-2.1 Medium", cost_tier: "Free" },
        {
          model_uid: "swe-2-1-medium-lightning",
          label: "SWE-2.1 Ultrafast Medium",
          cost_tier: "High cost",
          cost_summary: "$5 / 1M Input · $0.5 / 1M Cached input · $25 / 1M Output",
        },
      ],
    },
    {
      family_uid: "claude-opus-5-5",
      family_label: "Claude Opus 5.5",
      variants: [
        {
          model_uid: "claude-opus-5-5-medium",
          label: "Claude Opus 5.5 Medium",
          cost_tier: "High cost",
          cost_summary: "$4 / 1M Input · $0.2 / 1M Cached input · $20 / 1M Output",
        },
        {
          model_uid: "claude-opus-5-5-high-fast",
          label: "Claude Opus 5.5 High Fast",
          cost_tier: "High cost",
          cost_summary: "$8 / 1M Input · $0.4 / 1M Cached input · $40 / 1M Output",
        },
      ],
    },
    {
      family_uid: "fusion",
      family_label: "Fusion",
      variants: [
        {
          model_uid: "fusion-claude-opus-5-5-high-sidekick-swe-2-1-medium",
          label: "Fusion (Claude Opus 5.5 High + SWE-2.1 Medium)",
          cost_tier: "High cost",
          cost_summary:
            "$4 / 1M Input · $0.2 / 1M Cached input · $20 / 1M Output · Sidekick: Free",
        },
      ],
    },
  ],
};

describe("cost pricing & aggregation", () => {
  it("parses paid, free, and fusion primary pricing summaries", () => {
    assert.deepEqual(
      parsePrimaryPricingFromSummary(
        "$4 / 1M Input · $0.2 / 1M Cached input · $20 / 1M Output · Sidekick: Free",
        "High cost",
      ),
      {
        inputUsdPerMillion: 4,
        cachedInputUsdPerMillion: 0.2,
        outputUsdPerMillion: 20,
        isFree: false,
      },
    );

    assert.deepEqual(parsePrimaryPricingFromSummary(undefined, "Free"), {
      inputUsdPerMillion: 0,
      cachedInputUsdPerMillion: 0,
      outputUsdPerMillion: 0,
      isFree: true,
    });
  });

  it("resolves variant pricing across effort levels and speed modes", () => {
    const index = buildPricingIndex(SAMPLE_CLI_MODELS);

    const opusMax = resolveModelPricing(index, "claude-opus-5-5-max");
    assert.equal(opusMax?.inputUsdPerMillion, 4);
    assert.equal(opusMax?.outputUsdPerMillion, 20);

    const opusFast = resolveModelPricing(index, "claude-opus-5-5-medium", "fast");
    assert.equal(opusFast?.inputUsdPerMillion, 8);
    assert.equal(opusFast?.outputUsdPerMillion, 40);

    const sweFree = resolveModelPricing(index, "swe-2-1-high");
    assert.equal(sweFree?.isFree, true);

    const sweUltrafast = resolveModelPricing(index, "swe-2-1-high", "ultrafast");
    assert.equal(sweUltrafast?.inputUsdPerMillion, 5);

    assert.equal(resolveModelPricing(index, "compactor"), null);
  });

  it("aggregates mixed Fusion Lead + Sidekick usage and builds clean session/turn metrics", () => {
    const index = buildPricingIndex(SAMPLE_CLI_MODELS);

    const before = aggregateSessionCostFromMessages(
      [
        {
          id: "m1",
          modelUid: "claude-opus-5-5-max",
          inputTokens: 50_000,
          cacheCreationTokens: 50_000, // 100K input => $0.40
          cacheReadTokens: 1_000_000, // 1M cached => $0.20
          outputTokens: 10_000, // 10K out => $0.20
        },
      ],
      index,
    );
    assert.equal(before.totalCostUsd, 0.8);
    assert.equal(before.allFree, false);

    const after = aggregateSessionCostFromMessages(
      [
        {
          id: "m1",
          modelUid: "claude-opus-5-5-max",
          inputTokens: 50_000,
          cacheCreationTokens: 50_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 10_000,
        },
        {
          id: "m2",
          modelUid: "swe-2-1-medium",
          inputTokens: 20_000,
          cacheCreationTokens: 0,
          cacheReadTokens: 80_000,
          outputTokens: 5_000,
        },
        {
          id: "m3",
          modelUid: "claude-opus-5-5-high",
          inputTokens: 25_000,
          cacheCreationTokens: 0, // 25K input => $0.10
          cacheReadTokens: 0,
          outputTokens: 5_000, // 5K out => $0.10
        },
      ],
      index,
    );

    assert.equal(after.totalCostUsd, 1);
    assert.equal(after.byModel.length, 2);
    assert.equal(after.byModel[0].label, "Claude Opus 5.5");
    assert.equal(after.byModel[0].costUsd, 1);
    assert.equal(after.byModel[1].label, "SWE-2.1");
    assert.equal(after.byModel[1].isFree, true);

    const sessionMetrics = buildSessionMetrics(after);
    assert.equal(sessionMetrics[0].label, "Cost");
    assert.equal(sessionMetrics[0].value, "$1.00");
    assert.equal(sessionMetrics[1].label, "Tokens");
    assert.ok(sessionMetrics.some((m) => m.label === "Claude Opus 5.5" && m.value === "$1.00"));
    assert.ok(sessionMetrics.some((m) => m.label === "SWE-2.1" && m.value.startsWith("Free")));

    const delta = diffSessionCostSnapshots(before, after);
    assert.ok(delta);
    assert.equal(delta.totalCostUsd, 0.2);
    const turnMetrics = buildTurnMetrics(delta);
    assert.ok(turnMetrics);
    assert.equal(turnMetrics[0].label, "Cost");
    assert.equal(turnMetrics[0].value, "$0.20");
  });

  it("formats USD values clearly across micro and standard magnitudes", () => {
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(0.00002), "<$0.0001");
    assert.equal(formatUsd(0.0042), "$0.0042");
    assert.equal(formatUsd(0.25), "$0.25");
    assert.equal(formatUsd(1.425), "$1.43");
  });

  it("reads and deduplicates assistant messages from a Devin SQLite sessions.db", async () => {
    const sqlite = await preloadNodeSqlite();
    assert.ok(sqlite, "node:sqlite should be available in Node 22+");

    const dir = mkdtempSync(join(tmpdir(), "devin-cost-test-"));
    const dbPath = join(dir, "sessions.db");
    try {
      const db = new sqlite.DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT);
        CREATE TABLE message_nodes (
          row_id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          node_id INTEGER NOT NULL,
          chat_message TEXT NOT NULL
        );
      `);
      const insertSession = db.prepare("INSERT INTO sessions (id, model) VALUES (?, ?)");
      insertSession.all("sess-abc", "claude-opus-5-5-high");

      const insertNode = db.prepare(
        "INSERT INTO message_nodes (session_id, node_id, chat_message) VALUES (?, ?, ?)",
      );
      // Duplicate request_id: larger token row should win
      insertNode.all(
        "sess-abc",
        1,
        JSON.stringify({
          role: "assistant",
          message_id: "msg-1",
          metadata: {
            request_id: "req-1",
            generation_model: "claude-opus-5-5-high",
            metrics: { input_tokens: 1000, output_tokens: 100 },
          },
        }),
      );
      insertNode.all(
        "sess-abc",
        2,
        JSON.stringify({
          role: "assistant",
          message_id: "msg-1",
          metadata: {
            request_id: "req-1",
            generation_model: "claude-opus-5-5-high",
            metrics: {
              input_tokens: 100_000,
              cache_creation_tokens: 0,
              cache_read_tokens: 500_000,
              output_tokens: 10_000,
            },
          },
        }),
      );
      // Non-assistant message should be ignored
      insertNode.all(
        "sess-abc",
        3,
        JSON.stringify({ role: "user", message_id: "u-1", content: "hello" }),
      );
      db.close();

      const index = buildPricingIndex(SAMPLE_CLI_MODELS);
      const asyncSnap = await readDevinSessionCostSnapshot({
        sessionId: "sess-abc",
        pricingIndex: index,
        dbPath,
      });
      const syncSnap = readDevinSessionCostSnapshotSync({
        sessionId: "sess-abc",
        pricingIndex: index,
        dbPath,
      });

      // 100K * $4/1M ($0.40) + 500K * $0.2/1M ($0.10) + 10K * $20/1M ($0.20) = $0.70
      assert.ok(asyncSnap);
      assert.equal(asyncSnap.messageCount, 1);
      assert.equal(asyncSnap.totalCostUsd, 0.7);
      assert.deepEqual(syncSnap, asyncSnap);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
