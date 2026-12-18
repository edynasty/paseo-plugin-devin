import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderMetric } from "@getpaseo/plugin/server/provider";
import {
  extractEffortSuffix,
  parseFusionNativeModelId,
  stripSpeedSuffix,
  type DevinCliModelsOutput,
} from "./models.js";

export interface ModelTokenPricing {
  readonly inputUsdPerMillion: number;
  readonly cachedInputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  readonly isFree: boolean;
}

export interface ModelPricingIndex {
  readonly byUid: ReadonlyMap<string, ModelTokenPricing>;
  readonly byRootSpeed: ReadonlyMap<string, ModelTokenPricing>;
  readonly labelByUid: ReadonlyMap<string, string>;
  readonly labelByRoot: ReadonlyMap<string, string>;
}

export interface TokenUsageCounts {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

export interface ModelCostBreakdown extends TokenUsageCounts {
  readonly modelKey: string;
  readonly label: string;
  readonly messageCount: number;
  readonly costUsd: number;
  readonly isFree: boolean;
  readonly priced: boolean;
}

export interface SessionCostSnapshot extends TokenUsageCounts {
  readonly totalCostUsd: number;
  readonly messageCount: number;
  readonly allFree: boolean;
  readonly hasKnownPricing: boolean;
  readonly byModel: readonly ModelCostBreakdown[];
}

export interface DevinMessageUsageRow {
  readonly id: string;
  readonly modelUid: string;
  readonly inputTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
}

export function getDefaultDevinSessionsDbPath(): string {
  return join(homedir(), ".local", "share", "devin", "cli", "sessions.db");
}

export function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function toNonNegativeNumber(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function normalizeModelRoot(modelUid: string): { root: string; speed: "standard" | "fast" | "ultrafast" } {
  const { base: withoutSpeed, speed } = stripSpeedSuffix(modelUid);
  let cursor = withoutSpeed;
  if (cursor.endsWith("-1m")) cursor = cursor.slice(0, -"-1m".length);
  if (cursor.endsWith("-thinking")) cursor = cursor.slice(0, -"-thinking".length);
  const { root } = extractEffortSuffix(cursor);
  return { root, speed };
}

function humanizeModelRoot(root: string): string {
  return root
    .split("-")
    .filter(Boolean)
    .map((part) => {
      if (part === "gpt") return "GPT";
      if (part === "swe") return "SWE";
      if (part === "glm") return "GLM";
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ")
    .replace(/\b(GPT|SWE|GLM) (\d+) (\d+)\b/g, "$1-$2.$3")
    .replace(/\b(Claude [A-Za-z]+) (\d+) (\d+)\b/g, "$1 $2.$3");
}

function parseRateSegment(segment: string): ModelTokenPricing | null {
  const trimmed = segment.trim();
  if (!trimmed) return null;
  if (/^free$/i.test(trimmed)) {
    return {
      inputUsdPerMillion: 0,
      cachedInputUsdPerMillion: 0,
      outputUsdPerMillion: 0,
      isFree: true,
    };
  }

  let inputUsdPerMillion: number | undefined;
  let cachedInputUsdPerMillion: number | undefined;
  let outputUsdPerMillion: number | undefined;

  for (const part of trimmed.split("·")) {
    const item = part.trim();
    const match = /^\$([\d.]+)\s*\/\s*1M\s+(.+)$/i.exec(item);
    if (!match) continue;
    const rate = Number(match[1]);
    if (!Number.isFinite(rate) || rate < 0) continue;
    const label = match[2].trim().toLowerCase();
    if (label.includes("cached")) {
      cachedInputUsdPerMillion = rate;
    } else if (label.includes("output")) {
      outputUsdPerMillion = rate;
    } else if (label.includes("input")) {
      inputUsdPerMillion = rate;
    }
  }

  if (
    inputUsdPerMillion === undefined &&
    cachedInputUsdPerMillion === undefined &&
    outputUsdPerMillion === undefined
  ) {
    return null;
  }

  const input = inputUsdPerMillion ?? 0;
  const cached = cachedInputUsdPerMillion ?? input;
  const output = outputUsdPerMillion ?? 0;
  return {
    inputUsdPerMillion: input,
    cachedInputUsdPerMillion: cached,
    outputUsdPerMillion: output,
    isFree: input === 0 && cached === 0 && output === 0,
  };
}

/**
 * Extracts primary (non-Sidekick) USD/1M pricing from a Devin CLI variant's `cost_summary` / `cost_tier`.
 */
export function parsePrimaryPricingFromSummary(
  costSummary?: string,
  costTier?: string,
): ModelTokenPricing | null {
  if (costSummary) {
    const sidekickColon = /·\s*Sidekick:\s*/i.exec(costSummary);
    const primarySegment = sidekickColon
      ? costSummary.slice(0, sidekickColon.index)
      : costSummary
          .split("·")
          .filter((part) => !/\bsidekick\b/i.test(part))
          .join(" · ");
    const parsed = parseRateSegment(primarySegment);
    if (parsed) return parsed;
  }
  if (costTier?.trim().toLowerCase() === "free") {
    return {
      inputUsdPerMillion: 0,
      cachedInputUsdPerMillion: 0,
      outputUsdPerMillion: 0,
      isFree: true,
    };
  }
  return null;
}

export function buildPricingIndex(cliModels: DevinCliModelsOutput | null): ModelPricingIndex {
  const byUid = new Map<string, ModelTokenPricing>();
  const byRootSpeed = new Map<string, ModelTokenPricing>();
  const labelByUid = new Map<string, string>();
  const labelByRoot = new Map<string, string>();

  if (!cliModels) {
    return { byUid, byRootSpeed, labelByUid, labelByRoot };
  }

  for (const family of cliModels.families) {
    const isFusionFamily = family.family_uid === "fusion";
    if (!isFusionFamily) {
      const normalizedFamilyUid = family.family_uid.toLowerCase().replace(/\./g, "-");
      labelByRoot.set(normalizedFamilyUid, family.family_label);
    }

    for (const variant of family.variants) {
      if (!isFusionFamily) {
        labelByUid.set(variant.model_uid, family.family_label);
      }
      const pricing = parsePrimaryPricingFromSummary(variant.cost_summary, variant.cost_tier);
      if (pricing) {
        byUid.set(variant.model_uid, pricing);
      }

      if (!isFusionFamily) {
        const { root, speed } = normalizeModelRoot(variant.model_uid);
        if (!labelByRoot.has(root)) {
          labelByRoot.set(root, family.family_label);
        }
        if (pricing) {
          const key = `${root}|${speed}`;
          if (!byRootSpeed.has(key)) {
            byRootSpeed.set(key, pricing);
          }
        }
      }
    }
  }

  return { byUid, byRootSpeed, labelByUid, labelByRoot };
}

export function resolveModelPricing(
  index: ModelPricingIndex,
  modelUid: string,
  preferredSpeed?: string,
): ModelTokenPricing | null {
  const uid = modelUid.trim();
  if (!uid || uid.toLowerCase() === "compactor") return null;

  const normalizedSpeed =
    preferredSpeed === "fast" || preferredSpeed === "ultrafast" ? preferredSpeed : "standard";

  if (uid.startsWith("fusion-")) {
    const exact = index.byUid.get(uid);
    if (exact && normalizedSpeed === "standard") return exact;
    const parsed = parseFusionNativeModelId(uid);
    if (parsed) {
      const leadPriced =
        index.byRootSpeed.get(`${parsed.leadId}|${normalizedSpeed}`) ??
        index.byRootSpeed.get(`${parsed.leadId}|standard`);
      if (leadPriced) return leadPriced;
    }
    return exact ?? null;
  }

  const { root, speed: uidSpeed } = normalizeModelRoot(uid);
  if (uidSpeed === "standard" && normalizedSpeed !== "standard") {
    const speedMatch = index.byRootSpeed.get(`${root}|${normalizedSpeed}`);
    if (speedMatch) return speedMatch;
  }

  const exact = index.byUid.get(uid);
  if (exact) return exact;

  return (
    index.byRootSpeed.get(`${root}|${uidSpeed}`) ??
    index.byRootSpeed.get(`${root}|standard`) ??
    null
  );
}

export function resolveModelDisplayGroup(
  index: ModelPricingIndex,
  modelUid: string,
): { key: string; label: string } {
  const uid = modelUid.trim();
  if (!uid) return { key: "unknown", label: "Unknown" };
  if (uid.toLowerCase() === "compactor") {
    return { key: "compactor", label: "Compactor" };
  }
  if (uid.startsWith("fusion-")) {
    const parsed = parseFusionNativeModelId(uid);
    if (parsed) {
      const leadLabel = index.labelByRoot.get(parsed.leadId) ?? humanizeModelRoot(parsed.leadId);
      return { key: parsed.leadId, label: leadLabel };
    }
  }
  const { root } = normalizeModelRoot(uid);
  const label = index.labelByUid.get(uid) ?? index.labelByRoot.get(root) ?? humanizeModelRoot(root);
  return { key: root, label };
}

export function computeTokensCostUsd(
  tokens: TokenUsageCounts,
  pricing: ModelTokenPricing,
): number {
  if (pricing.isFree) return 0;
  const usd =
    (tokens.inputTokens * pricing.inputUsdPerMillion +
      tokens.cachedInputTokens * pricing.cachedInputUsdPerMillion +
      tokens.outputTokens * pricing.outputUsdPerMillion) /
    1_000_000;
  return roundUsd(usd);
}

export function aggregateSessionCostFromMessages(
  rows: readonly DevinMessageUsageRow[],
  pricingIndex: ModelPricingIndex,
): SessionCostSnapshot {
  let totalCostUsd = 0;
  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let totalMessages = 0;
  let hasKnownPricing = false;
  let allPricedAreFree = true;

  const groups = new Map<
    string,
    {
      label: string;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      messageCount: number;
      costUsd: number;
      isFree: boolean;
      priced: boolean;
    }
  >();

  for (const row of rows) {
    const inputTokens = toNonNegativeNumber(row.inputTokens) + toNonNegativeNumber(row.cacheCreationTokens);
    const cachedInputTokens = toNonNegativeNumber(row.cacheReadTokens);
    const outputTokens = toNonNegativeNumber(row.outputTokens);
    if (inputTokens === 0 && cachedInputTokens === 0 && outputTokens === 0) continue;

    const pricing = resolveModelPricing(pricingIndex, row.modelUid);
    const rowCost = pricing
      ? computeTokensCostUsd({ inputTokens, cachedInputTokens, outputTokens }, pricing)
      : 0;

    if (pricing) {
      hasKnownPricing = true;
      if (!pricing.isFree) allPricedAreFree = false;
    }

    totalCostUsd += rowCost;
    totalInput += inputTokens;
    totalCached += cachedInputTokens;
    totalOutput += outputTokens;
    totalMessages += 1;

    const groupInfo = resolveModelDisplayGroup(pricingIndex, row.modelUid);
    let bucket = groups.get(groupInfo.key);
    if (!bucket) {
      bucket = {
        label: groupInfo.label,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        messageCount: 0,
        costUsd: 0,
        isFree: pricing?.isFree ?? false,
        priced: pricing !== null,
      };
      groups.set(groupInfo.key, bucket);
    }
    bucket.inputTokens += inputTokens;
    bucket.cachedInputTokens += cachedInputTokens;
    bucket.outputTokens += outputTokens;
    bucket.messageCount += 1;
    bucket.costUsd = roundUsd(bucket.costUsd + rowCost);
    if (pricing) {
      bucket.priced = true;
      if (!pricing.isFree) bucket.isFree = false;
    }
  }

  const byModel: ModelCostBreakdown[] = [...groups.entries()]
    .map(([modelKey, item]) => ({
      modelKey,
      ...item,
    }))
    .sort((a, b) => {
      if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
      const bTokens = b.inputTokens + b.cachedInputTokens + b.outputTokens;
      const aTokens = a.inputTokens + a.cachedInputTokens + a.outputTokens;
      return bTokens - aTokens;
    });

  return {
    totalCostUsd: roundUsd(totalCostUsd),
    inputTokens: totalInput,
    cachedInputTokens: totalCached,
    outputTokens: totalOutput,
    messageCount: totalMessages,
    allFree: hasKnownPricing && allPricedAreFree && roundUsd(totalCostUsd) === 0,
    hasKnownPricing,
    byModel,
  };
}

export function diffSessionCostSnapshots(
  before: SessionCostSnapshot | null,
  after: SessionCostSnapshot | null,
): SessionCostSnapshot | null {
  if (!after) return null;
  if (!before) return after;

  const inputTokens = Math.max(0, after.inputTokens - before.inputTokens);
  const cachedInputTokens = Math.max(0, after.cachedInputTokens - before.cachedInputTokens);
  const outputTokens = Math.max(0, after.outputTokens - before.outputTokens);
  const messageCount = Math.max(0, after.messageCount - before.messageCount);
  const totalCostUsd = roundUsd(Math.max(0, after.totalCostUsd - before.totalCostUsd));

  if (
    inputTokens === 0 &&
    cachedInputTokens === 0 &&
    outputTokens === 0 &&
    totalCostUsd === 0
  ) {
    return null;
  }

  const beforeByKey = new Map(before.byModel.map((item) => [item.modelKey, item]));
  const byModel: ModelCostBreakdown[] = [];
  for (const item of after.byModel) {
    const prev = beforeByKey.get(item.modelKey);
    const dIn = Math.max(0, item.inputTokens - (prev?.inputTokens ?? 0));
    const dCached = Math.max(0, item.cachedInputTokens - (prev?.cachedInputTokens ?? 0));
    const dOut = Math.max(0, item.outputTokens - (prev?.outputTokens ?? 0));
    const dCount = Math.max(0, item.messageCount - (prev?.messageCount ?? 0));
    const dCost = roundUsd(Math.max(0, item.costUsd - (prev?.costUsd ?? 0)));
    if (dIn === 0 && dCached === 0 && dOut === 0 && dCost === 0) continue;
    byModel.push({
      modelKey: item.modelKey,
      label: item.label,
      inputTokens: dIn,
      cachedInputTokens: dCached,
      outputTokens: dOut,
      messageCount: dCount,
      costUsd: dCost,
      isFree: item.isFree && dCost === 0,
      priced: item.priced,
    });
  }

  const hasKnownPricing = byModel.some((item) => item.priced) || after.hasKnownPricing;
  const allFree =
    hasKnownPricing &&
    totalCostUsd === 0 &&
    (byModel.length > 0 ? byModel.every((item) => item.isFree) : after.allFree);

  return {
    totalCostUsd,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    messageCount,
    allFree,
    hasKnownPricing,
    byModel,
  };
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.0001) return "<$0.0001";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  if (amount < 1) return `$${amount.toFixed(3).replace(/0$/, "")}`;
  return `$${amount.toFixed(2)}`;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 100 ? Math.round(m) : Number(m.toFixed(1))}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  return `${Math.round(tokens)}`;
}

export function formatTokenSummary(tokens: TokenUsageCounts): string {
  const parts: string[] = [];
  if (tokens.inputTokens > 0) parts.push(`${formatCompactTokens(tokens.inputTokens)} in`);
  if (tokens.cachedInputTokens > 0) {
    parts.push(`${formatCompactTokens(tokens.cachedInputTokens)} cached`);
  }
  if (tokens.outputTokens > 0) parts.push(`${formatCompactTokens(tokens.outputTokens)} out`);
  return parts.length > 0 ? parts.join(" · ") : "0 tokens";
}

export function buildSessionMetrics(snapshot: SessionCostSnapshot): ProviderMetric[] {
  const metrics: ProviderMetric[] = [];
  if (snapshot.hasKnownPricing) {
    metrics.push({
      label: "Cost",
      value: snapshot.allFree ? "Free ($0.00)" : formatUsd(snapshot.totalCostUsd),
      ...(snapshot.allFree ? { tone: "ok" as const } : {}),
    });
  }

  const totalTokens = snapshot.inputTokens + snapshot.cachedInputTokens + snapshot.outputTokens;
  if (totalTokens > 0) {
    metrics.push({
      label: "Tokens",
      value: formatTokenSummary(snapshot),
    });
  }

  const visibleModels = snapshot.byModel.filter((m) => m.modelKey !== "compactor");
  if (visibleModels.length > 1) {
    for (const model of visibleModels.slice(0, 3)) {
      const modelTokens = model.inputTokens + model.cachedInputTokens + model.outputTokens;
      const value = model.isFree
        ? `Free · ${formatCompactTokens(modelTokens)}`
        : model.priced
          ? formatUsd(model.costUsd)
          : formatCompactTokens(modelTokens);
      metrics.push({
        label: model.label,
        value,
        ...(model.isFree ? { tone: "ok" as const } : {}),
      });
    }
  }

  return metrics;
}

export function buildTurnMetrics(delta: SessionCostSnapshot | null): ProviderMetric[] | undefined {
  if (!delta) return undefined;
  const metrics: ProviderMetric[] = [];
  if (delta.hasKnownPricing) {
    metrics.push({
      label: "Cost",
      value: delta.allFree ? "Free" : formatUsd(delta.totalCostUsd),
      ...(delta.allFree ? { tone: "ok" as const } : {}),
    });
  }
  const totalTokens = delta.inputTokens + delta.cachedInputTokens + delta.outputTokens;
  if (totalTokens > 0) {
    metrics.push({
      label: "Tokens",
      value: formatTokenSummary(delta),
    });
  }
  return metrics.length > 0 ? metrics : undefined;
}

type SqliteModuleLike = {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean; timeout?: number },
  ) => {
    exec(sql: string): void;
    prepare(sql: string): {
      get(...params: unknown[]): unknown;
      all(...params: unknown[]): unknown[];
    };
    close(): void;
  };
};

let cachedSqliteModule: Promise<SqliteModuleLike | null> | null = null;
let resolvedSqliteModule: SqliteModuleLike | null = null;

export async function preloadNodeSqlite(): Promise<SqliteModuleLike | null> {
  if (!cachedSqliteModule) {
    cachedSqliteModule = import("node:sqlite")
      .then((mod) => {
        resolvedSqliteModule = mod as unknown as SqliteModuleLike;
        return resolvedSqliteModule;
      })
      .catch(() => null);
  }
  return cachedSqliteModule;
}

export function readDevinSessionMessagesFromDbSync(
  sessionId: string,
  dbPath: string = getDefaultDevinSessionsDbPath(),
  sqliteOverride?: SqliteModuleLike | null,
): DevinMessageUsageRow[] | null {
  const sqlite = sqliteOverride !== undefined ? sqliteOverride : resolvedSqliteModule;
  if (!sqlite) return null;

  let db: InstanceType<SqliteModuleLike["DatabaseSync"]> | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 1000;");
    } catch {
      // Ignore pragma failures on read-only handles.
    }

    const sessionRow = db
      .prepare("SELECT model FROM sessions WHERE id = ?")
      .get(sessionId) as { model?: unknown } | undefined;
    if (!sessionRow) return null;
    const sessionModel = typeof sessionRow.model === "string" ? sessionRow.model.trim() : "";

    const rawRows = db
      .prepare(
        "SELECT node_id, chat_message FROM message_nodes WHERE session_id = ? ORDER BY node_id ASC",
      )
      .all(sessionId) as Array<{ node_id: number; chat_message: string }>;

    const dedup = new Map<string, { score: number; row: DevinMessageUsageRow }>();
    for (const raw of rawRows) {
      let cm: Record<string, unknown>;
      try {
        cm = JSON.parse(raw.chat_message) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (cm.role !== "assistant") continue;
      const meta =
        cm.metadata && typeof cm.metadata === "object"
          ? (cm.metadata as Record<string, unknown>)
          : null;
      if (!meta) continue;
      const metrics =
        meta.metrics && typeof meta.metrics === "object"
          ? (meta.metrics as Record<string, unknown>)
          : null;
      if (!metrics) continue;

      const inputTokens = toNonNegativeNumber(metrics.input_tokens);
      const cacheCreationTokens = toNonNegativeNumber(metrics.cache_creation_tokens);
      const cacheReadTokens = toNonNegativeNumber(metrics.cache_read_tokens);
      const outputTokens = toNonNegativeNumber(metrics.output_tokens);
      const score = inputTokens + cacheCreationTokens + cacheReadTokens + outputTokens;
      if (score <= 0) continue;

      const dedupKey = String(meta.request_id || cm.message_id || `node_${raw.node_id}`);
      const genModel =
        typeof meta.generation_model === "string" && meta.generation_model.trim()
          ? meta.generation_model.trim()
          : sessionModel;

      const existing = dedup.get(dedupKey);
      if (!existing || score >= existing.score) {
        dedup.set(dedupKey, {
          score,
          row: {
            id: dedupKey,
            modelUid: genModel,
            inputTokens,
            cacheCreationTokens,
            cacheReadTokens,
            outputTokens,
          },
        });
      }
    }

    return [...dedup.values()].map((entry) => entry.row);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

export async function readDevinSessionMessagesFromDb(
  sessionId: string,
  dbPath: string = getDefaultDevinSessionsDbPath(),
): Promise<DevinMessageUsageRow[] | null> {
  const sqlite = await preloadNodeSqlite();
  return readDevinSessionMessagesFromDbSync(sessionId, dbPath, sqlite);
}

export function readDevinSessionCostSnapshotSync(options: {
  sessionId: string;
  pricingIndex: ModelPricingIndex;
  dbPath?: string;
}): SessionCostSnapshot | null {
  const rows = readDevinSessionMessagesFromDbSync(options.sessionId, options.dbPath);
  if (!rows) return null;
  return aggregateSessionCostFromMessages(rows, options.pricingIndex);
}

export async function readDevinSessionCostSnapshot(options: {
  sessionId: string;
  pricingIndex: ModelPricingIndex;
  dbPath?: string;
}): Promise<SessionCostSnapshot | null> {
  const rows = await readDevinSessionMessagesFromDb(options.sessionId, options.dbPath);
  if (!rows) return null;
  return aggregateSessionCostFromMessages(rows, options.pricingIndex);
}
