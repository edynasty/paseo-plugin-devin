import { execCommand } from "@getpaseo/plugin/server";
import {
  runAcpProvider,
  type AcpConfigureContext,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderConfigState,
  ProviderConnection,
  ProviderEvent,
  ProviderInstallationLaunch,
  ProviderLaunch,
  ProviderMetric,
  ProviderPersistence,
  ProviderRegistration,
  ProviderSetting,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import {
  DEVIN_PROVIDER_ID,
  FUSION_MODEL_ID,
  OPTION_FUSION_LEAD,
  OPTION_FUSION_SIDEKICK,
  OPTION_SPEED,
  type DevinUiCatalog,
} from "../shared/catalog.js";
import {
  buildPricingIndex,
  buildSessionMetrics,
  buildTurnMetrics,
  computeTokensCostUsd,
  diffSessionCostSnapshots,
  preloadNodeSqlite,
  readDevinSessionCostSnapshotSync,
  resolveModelDisplayGroup,
  resolveModelPricing,
  roundUsd,
  type ModelPricingIndex,
  type SessionCostSnapshot,
} from "./cost.js";
import {
  buildDevinCatalogIndex,
  devinCliModelsOutputSchema,
  parseFusionNativeModelId,
  resolveFusionPairing,
  type AcpModelOption,
  type DevinCatalogIndex,
  type DevinCliModelsOutput,
} from "./models.js";

const CLI_MODELS_CACHE_TTL_MS = 60_000;
const CLI_MODELS_MAX_BUFFER = 8 * 1024 * 1024;
const DEVIN_DOCS_URL = "https://docs.devin.ai/cli";

interface SessionRuntimeState {
  leadId?: string;
  sidekickId?: string;
  desiredThinking?: string;
  desiredSpeed?: string;
}

export interface DevinCliModelsLoader {
  load(options?: {
    launch?: Pick<ProviderLaunch, "command" | "args" | "env">;
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<DevinCliModelsOutput | null>;
  getCached(): DevinCliModelsOutput | null;
}

function cliPrefixArgs(args: readonly string[]): string[] {
  const acpIndex = args.indexOf("acp");
  return acpIndex === -1 ? [...args] : args.slice(0, acpIndex);
}

export function createCliModelsLoader(): DevinCliModelsLoader {
  let cached: { data: DevinCliModelsOutput; expiresAt: number } | null = null;
  let inFlight: Promise<DevinCliModelsOutput | null> | null = null;

  return {
    getCached() {
      return cached?.data ?? null;
    },
    async load(options) {
      const now = Date.now();
      if (!options?.refresh && cached && cached.expiresAt > now) {
        return cached.data;
      }
      if (!options?.refresh && inFlight) {
        return inFlight;
      }
      const command = options?.launch?.command ?? "devin";
      const prefix = options?.launch ? cliPrefixArgs(options.launch.args) : [];

      const task = execCommand(command, [...prefix, "models", "list", "--format", "json"], {
        ...(options?.launch?.env ? { env: options.launch.env } : {}),
        timeout: 15_000,
        maxBuffer: CLI_MODELS_MAX_BUFFER,
        signal: options?.signal,
      })
        .then(({ stdout }) => {
          const parsed = devinCliModelsOutputSchema.safeParse(JSON.parse(stdout));
          if (!parsed.success) return null;
          cached = { data: parsed.data, expiresAt: Date.now() + CLI_MODELS_CACHE_TTL_MS };
          return parsed.data;
        })
        .catch(() => cached?.data ?? null)
        .finally(() => {
          if (inFlight === task) inFlight = null;
        });

      inFlight = task;
      return task;
    },
  };
}

function synthesizeAcpOptionsFromCli(cli: DevinCliModelsOutput): AcpModelOption[] {
  const options: AcpModelOption[] = [];
  for (const family of cli.families) {
    if (family.family_uid === "fusion") {
      // Emit one canonical ACP entry per (leadId, sidekickId) pair
      const seenPairs = new Set<string>();
      for (const variant of family.variants) {
        if (
          variant.model_uid.includes("-fast-") ||
          variant.model_uid.endsWith("-fast") ||
          variant.model_uid.endsWith("-priority") ||
          variant.model_uid.endsWith("-lightning")
        ) {
          continue;
        }
        const parsed = parseFusionNativeModelId(variant.model_uid);
        if (!parsed) continue;
        const pairKey = `${parsed.leadId}::${parsed.sidekickId}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        options.push({ id: variant.model_uid, label: variant.label });
      }
      continue;
    }
    const primary = family.variants[0];
    if (primary) {
      options.push({ id: primary.model_uid, label: family.family_label });
    }
  }
  return options;
}

export interface DevinProviderController {
  readonly registration: ProviderRegistration;
  getUiCatalog(options?: { refresh?: boolean }): Promise<DevinUiCatalog>;
}

export function createDevinTransformer(deps: {
  cliLoader: DevinCliModelsLoader;
  getIndex: () => DevinCatalogIndex | null;
  setIndex: (index: DevinCatalogIndex) => void;
  getLaunch: () => ProviderLaunch | undefined;
}): AcpTransformer {
  const sessions = new Map<string, SessionRuntimeState>();

  function sessionStateFor(sessionId: string): SessionRuntimeState {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {};
      sessions.set(sessionId, state);
    }
    return state;
  }

  function ensureIndexFromAcpModels(
    acpModels: readonly AcpModelOption[],
    acpDefaultModel?: string,
  ): DevinCatalogIndex {
    const existing = deps.getIndex();
    if (existing) return existing;
    const built = buildDevinCatalogIndex({
      acpModels,
      acpDefaultModel,
      cliModels: deps.cliLoader.getCached(),
    });
    deps.setIndex(built);
    return built;
  }

  async function applyFusionPairing(
    context: AcpConfigureContext,
    state: SessionRuntimeState,
    targetAcpModelId: string,
    opts: { preserveThinking: boolean; preserveSpeed: boolean },
  ): Promise<void> {
    const beforeValues = await context.config.read();
    const prevThinking =
      state.desiredThinking ??
      (typeof beforeValues.thought_level === "string" ? beforeValues.thought_level : undefined);
    const prevSpeed =
      state.desiredSpeed ??
      (typeof beforeValues.speed === "string" ? beforeValues.speed : undefined);

    if (beforeValues.model !== targetAcpModelId) {
      await context.config.set("model", targetAcpModelId);
    }

    const afterCatalog = context.catalog();
    const afterValues = await context.config.read();

    if (
      opts.preserveThinking &&
      prevThinking &&
      afterCatalog.thinkingOptions?.some((option) => option.id === prevThinking) &&
      afterValues.thought_level !== prevThinking
    ) {
      await context.config.set("thought_level", prevThinking);
    }

    if (
      opts.preserveSpeed &&
      prevSpeed &&
      "speed" in afterValues &&
      afterValues.speed !== prevSpeed
    ) {
      try {
        await context.config.set("speed", prevSpeed);
      } catch {
        // Selected pairing may not support the previous speed (e.g. Fast unavailable on this sidekick).
      }
    }
  }

  return {
    async discover(catalog) {
      if (catalog.models.length === 0) return catalog;
      const cliModels = await deps.cliLoader.load({ launch: deps.getLaunch() });
      const index = buildDevinCatalogIndex({
        acpModels: catalog.models.map((model) => ({ id: model.id, label: model.label })),
        acpDefaultModel: catalog.defaultModel,
        cliModels,
      });
      deps.setIndex(index);

      return {
        ...catalog,
        models: [...index.paseoModels],
        defaultModel: index.defaultModelId ?? catalog.defaultModel,
        defaultThinkingOption: index.defaultThinkingOptionId ?? catalog.defaultThinkingOption,
      };
    },

    async configure(change, context) {
      const liveCatalog = context.catalog();
      const index = ensureIndexFromAcpModels(
        liveCatalog.models.map((m) => ({ id: m.id, label: m.label })),
        liveCatalog.defaultModel,
      );
      const state = sessionStateFor(context.sessionId);

      if (change.target === "model") {
        if (change.value === FUSION_MODEL_ID) {
          const pairing = resolveFusionPairing(index, state.leadId, state.sidekickId);
          if (!pairing) {
            throw new Error("Fusion is not available for this Devin account.");
          }
          state.leadId = pairing.leadId;
          state.sidekickId = pairing.sidekickId;
          await context.config.set("model", pairing.acpModelId);
          return "handled";
        }
        if (change.value && change.value.startsWith("fusion-")) {
          const parsed =
            index.fusionByAcpId.get(change.value) ?? parseFusionNativeModelId(change.value);
          if (parsed) {
            state.leadId = parsed.leadId;
            state.sidekickId = parsed.sidekickId;
          }
          state.desiredThinking = undefined;
          state.desiredSpeed = undefined;
          await context.config.set("model", change.value);
          return "handled";
        }
        state.desiredThinking = undefined;
        state.desiredSpeed = undefined;
        return "pass";
      }

      if (
        change.target === "setting" &&
        (change.id === OPTION_FUSION_LEAD || change.id === OPTION_FUSION_SIDEKICK)
      ) {
        const nextValue = typeof change.value === "string" && change.value.length > 0 ? change.value : undefined;
        if (change.id === OPTION_FUSION_LEAD) {
          state.leadId = nextValue;
        } else {
          state.sidekickId = nextValue;
        }

        const currentValues = await context.config.read();
        const activeNativeModel =
          typeof currentValues.model === "string" ? currentValues.model : undefined;
        if (!activeNativeModel || !activeNativeModel.startsWith("fusion-")) {
          // Non-Fusion session: store preference quietly without failing session.open.
          return "handled";
        }

        const activeParsed =
          index.fusionByAcpId.get(activeNativeModel) ?? parseFusionNativeModelId(activeNativeModel);
        const leadId = state.leadId ?? activeParsed?.leadId;
        const sidekickId = state.sidekickId ?? activeParsed?.sidekickId;
        const pairing = resolveFusionPairing(index, leadId, sidekickId);
        if (!pairing) return "handled";

        state.leadId = pairing.leadId;
        state.sidekickId = pairing.sidekickId;
        await applyFusionPairing(context, state, pairing.acpModelId, {
          preserveThinking: true,
          preserveSpeed: true,
        });
        return "handled";
      }

      if (change.target === "thinking") {
        if (change.value === null) {
          state.desiredThinking = undefined;
          return "handled";
        }
        state.desiredThinking = change.value;
        const available = context.catalog().thinkingOptions ?? [];
        if (available.length === 0 || !available.some((opt) => opt.id === change.value)) {
          // Model does not expose this effort level (e.g. Adaptive or Gemini 4 Neon Fusion).
          return "handled";
        }
        await context.config.set("thought_level", change.value);
        return "handled";
      }

      if (change.target === "setting" && change.id === OPTION_SPEED) {
        const targetSpeed = change.value === null ? "standard" : String(change.value);
        state.desiredSpeed = targetSpeed;
        const currentValues = await context.config.read();
        if (!("speed" in currentValues)) {
          return "handled";
        }
        if (currentValues.speed === targetSpeed) {
          return "handled";
        }
        try {
          await context.config.set("speed", targetSpeed);
        } catch {
          // Ignore unsupported speed value when switching models with different speed tiers.
        }
        return "handled";
      }

      return "pass";
    },

    config(configState, context): ProviderConfigState {
      const index = ensureIndexFromAcpModels(
        configState.models.map((model) => ({ id: model.id, label: model.label })),
        configState.model,
      );
      const state = sessionStateFor(context.sessionId);
      const nativeModel = configState.model;
      const baseSettings = (configState.settings ?? []).filter(
        (setting) => setting.id !== OPTION_FUSION_LEAD && setting.id !== OPTION_FUSION_SIDEKICK,
      );

      if (nativeModel && nativeModel.startsWith("fusion-") && index.uiCatalog.fusion) {
        const parsed =
          index.fusionByAcpId.get(nativeModel) ?? parseFusionNativeModelId(nativeModel);
        const leadId = parsed?.leadId ?? state.leadId ?? index.uiCatalog.fusion.defaultLeadId;
        const sidekickId =
          parsed?.sidekickId ?? state.sidekickId ?? index.uiCatalog.fusion.defaultSidekickId;
        state.leadId = leadId;
        state.sidekickId = sidekickId;

        const leadEntry =
          index.leadsById.get(leadId) ?? index.uiCatalog.fusion.leads[0];
        const validSidekickIds = leadEntry?.sidekickIds ?? [];
        const sidekickOptions = validSidekickIds
          .map((id) => index.sidekicksById.get(id))
          .filter((item): item is NonNullable<typeof item> => item !== undefined)
          .map((item) => ({ value: item.id, label: item.label }));

        const fusionSettings: ProviderSetting[] = [
          {
            type: "select",
            id: OPTION_FUSION_LEAD,
            label: "Lead",
            description: "Frontier lead model for Fusion planning and reasoning",
            value: leadId,
            options: index.uiCatalog.fusion.leads.map((lead) => ({
              value: lead.id,
              label: lead.label,
            })),
          },
          {
            type: "select",
            id: OPTION_FUSION_SIDEKICK,
            label: "Sidekick",
            description: "Cost-efficient sidekick model for Fusion implementation",
            value: sidekickId,
            options:
              sidekickOptions.length > 0
                ? sidekickOptions
                : index.uiCatalog.fusion.sidekicks.map((sk) => ({
                    value: sk.id,
                    label: sk.label,
                  })),
          },
          ...baseSettings,
        ];

        return {
          ...configState,
          model: FUSION_MODEL_ID,
          models: [...index.paseoModels],
          settings: fusionSettings,
        };
      }

      return {
        ...configState,
        models: [...index.paseoModels],
        settings: baseSettings,
      };
    },
  };
}

async function readDevinVersion(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const prefix = cliPrefixArgs(launch.args);
  const { stdout } = await execCommand(launch.command, [...prefix, "--version"], {
    env: launch.env,
    timeout: 5_000,
    maxBuffer: 8_192,
    signal,
  });
  const firstLine = stdout.trim().split("\n")[0]?.trim();
  return firstLine || undefined;
}

async function readDevinAuthStatus(
  launch: Pick<ProviderLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<{ loggedIn: boolean; summary: string }> {
  try {
    const prefix = cliPrefixArgs(launch.args);
    const { stdout, stderr } = await execCommand(launch.command, [...prefix, "auth", "status"], {
      env: launch.env,
      timeout: 5_000,
      maxBuffer: 16_384,
      signal,
    });
    const combined = `${stdout}\n${stderr}`;
    if (/not logged in/i.test(combined)) {
      return {
        loggedIn: false,
        summary: "Not logged in to Devin CLI. Run `devin auth login` on the daemon host.",
      };
    }
    const nameMatch = /^\s*Name:\s*(.+)$/m.exec(combined);
    const name = nameMatch?.[1]?.trim();
    return {
      loggedIn: true,
      summary: name ? `Devin account: ${name}` : "Devin CLI authenticated",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not logged in/i.test(message)) {
      return {
        loggedIn: false,
        summary: "Not logged in to Devin CLI. Run `devin auth login` on the daemon host.",
      };
    }
    return { loggedIn: true, summary: "Devin CLI available (auth probe skipped)" };
  }
}

interface SessionCostTracker {
  nativeSessionId?: string;
  activeModelId?: string;
  activeLeadId?: string;
  activeSpeed?: string;
  lastSnapshot: SessionCostSnapshot | null;
  turnStartSnapshot: SessionCostSnapshot | null;
  lastUsage?: ProviderUsage;
  lastMetricsKey?: string;
  lastFallbackUsageKey?: string;
  fallback: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalCostUsd: number;
    messageCount: number;
    allFree: boolean;
    hasKnownPricing: boolean;
    modelKey?: string;
    modelLabel?: string;
  };
}

function extractNativeSessionId(persistence?: ProviderPersistence): string | undefined {
  if (!persistence || typeof persistence.data !== "object" || persistence.data === null) {
    return undefined;
  }
  const raw = (persistence.data as Record<string, unknown>).sessionId;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

function createEmptyCostTracker(): SessionCostTracker {
  return {
    lastSnapshot: null,
    turnStartSnapshot: null,
    fallback: {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
      messageCount: 0,
      allFree: true,
      hasKnownPricing: false,
    },
  };
}

function fallbackSnapshotFrom(tracker: SessionCostTracker): SessionCostSnapshot | null {
  const fb = tracker.fallback;
  if (
    fb.messageCount === 0 &&
    fb.inputTokens === 0 &&
    fb.cachedInputTokens === 0 &&
    fb.outputTokens === 0 &&
    fb.totalCostUsd === 0
  ) {
    return null;
  }
  return {
    totalCostUsd: roundUsd(fb.totalCostUsd),
    inputTokens: fb.inputTokens,
    cachedInputTokens: fb.cachedInputTokens,
    outputTokens: fb.outputTokens,
    messageCount: fb.messageCount,
    allFree: fb.hasKnownPricing && fb.allFree && roundUsd(fb.totalCostUsd) === 0,
    hasKnownPricing: fb.hasKnownPricing,
    byModel:
      fb.modelKey && fb.modelLabel
        ? [
            {
              modelKey: fb.modelKey,
              label: fb.modelLabel,
              inputTokens: fb.inputTokens,
              cachedInputTokens: fb.cachedInputTokens,
              outputTokens: fb.outputTokens,
              messageCount: fb.messageCount,
              costUsd: roundUsd(fb.totalCostUsd),
              isFree: fb.hasKnownPricing && fb.allFree && roundUsd(fb.totalCostUsd) === 0,
              priced: fb.hasKnownPricing,
            },
          ]
        : [],
  };
}

function mergeTurnMetrics(
  existing: readonly ProviderMetric[] | undefined,
  extra: readonly ProviderMetric[] | undefined,
): readonly ProviderMetric[] | undefined {
  if (!extra || extra.length === 0) return existing;
  if (!existing || existing.length === 0) return extra;
  const existingLabels = new Set(existing.map((m) => m.label.toLowerCase()));
  const merged = [...existing];
  for (const metric of extra) {
    if (!existingLabels.has(metric.label.toLowerCase())) {
      merged.push(metric);
    }
  }
  return merged;
}

export function wrapConnectionWithCostTracking(
  connection: ProviderConnection,
  options: {
    supportsSessionMetrics: boolean;
    getPricingIndex: () => ModelPricingIndex;
    readSessionSnapshot?: (
      nativeSessionId: string,
      pricingIndex: ModelPricingIndex,
    ) => SessionCostSnapshot | null;
  },
): ProviderConnection {
  const readSnapshot =
    options.readSessionSnapshot ??
    ((nativeSessionId, pricingIndex) =>
      readDevinSessionCostSnapshotSync({ sessionId: nativeSessionId, pricingIndex }));

  const capabilities =
    options.supportsSessionMetrics && !connection.capabilities.includes("session.metrics")
      ? [...connection.capabilities, "session.metrics"]
      : connection.capabilities;

  const trackers = new Map<string, SessionCostTracker>();

  function trackerFor(sessionId: string): SessionCostTracker {
    let tracker = trackers.get(sessionId);
    if (!tracker) {
      tracker = createEmptyCostTracker();
      trackers.set(sessionId, tracker);
    }
    return tracker;
  }

  function resolveSnapshot(tracker: SessionCostTracker): SessionCostSnapshot | null {
    const pricingIndex = options.getPricingIndex();
    if (tracker.nativeSessionId) {
      const dbSnapshot = readSnapshot(tracker.nativeSessionId, pricingIndex);
      if (dbSnapshot && dbSnapshot.messageCount > 0) {
        return dbSnapshot;
      }
    }
    return fallbackSnapshotFrom(tracker);
  }

  function emitSessionMetricsIfChanged(
    listener: (event: ProviderEvent) => void,
    sessionId: string,
    tracker: SessionCostTracker,
    snapshot: SessionCostSnapshot | null,
  ): void {
    if (!options.supportsSessionMetrics || !snapshot) return;
    const metrics = buildSessionMetrics(snapshot);
    if (metrics.length === 0) return;
    const key = JSON.stringify(metrics);
    if (tracker.lastMetricsKey === key) return;
    tracker.lastMetricsKey = key;
    listener({
      type: "session.metrics",
      sessionId,
      metrics,
    });
  }

  return {
    version: connection.version,
    capabilities,
    send(input) {
      return connection.send(input);
    },
    close() {
      trackers.clear();
      return connection.close();
    },
    onEvent(listener) {
      return connection.onEvent((event) => {
        if (event.type === "session.opened") {
          const tracker = trackerFor(event.sessionId);
          tracker.nativeSessionId = extractNativeSessionId(event.persistence);
          const nextCaps =
            options.supportsSessionMetrics && !event.capabilities.includes("session.metrics")
              ? [...event.capabilities, "session.metrics"]
              : event.capabilities;
          listener(nextCaps === event.capabilities ? event : { ...event, capabilities: nextCaps });

          const snapshot = resolveSnapshot(tracker);
          if (snapshot) {
            tracker.lastSnapshot = snapshot;
            emitSessionMetricsIfChanged(listener, event.sessionId, tracker, snapshot);
          }
          return;
        }

        if (event.type === "session.persistence") {
          const tracker = trackerFor(event.sessionId);
          tracker.nativeSessionId = extractNativeSessionId(event.persistence) ?? tracker.nativeSessionId;
          listener(event);
          return;
        }

        if (event.type === "session.config") {
          const tracker = trackerFor(event.sessionId);
          tracker.activeModelId = event.config.model;
          const leadSetting = event.config.settings?.find((s) => s.id === OPTION_FUSION_LEAD);
          if (leadSetting && typeof leadSetting.value === "string") {
            tracker.activeLeadId = leadSetting.value;
          }
          const speedSetting = event.config.settings?.find((s) => s.id === OPTION_SPEED);
          if (speedSetting && typeof speedSetting.value === "string") {
            tracker.activeSpeed = speedSetting.value;
          }
          listener(event);
          return;
        }

        if (event.type === "session.usage") {
          const tracker = trackerFor(event.sessionId);
          const pricingIndex = options.getPricingIndex();
          let snapshot = tracker.nativeSessionId
            ? readSnapshot(tracker.nativeSessionId, pricingIndex)
            : null;
          if (snapshot && snapshot.messageCount === 0) {
            snapshot = null;
          }

          // Fallback accumulator when local sessions.db has no record (e.g. cloud sessions)
          if (!snapshot && event.turnId) {
            const inTok = event.usage.inputTokens ?? 0;
            const cachedTok = event.usage.cachedInputTokens ?? 0;
            const outTok = event.usage.outputTokens ?? 0;
            const usageKey = `${event.turnId}|${inTok}|${cachedTok}|${outTok}`;
            if ((inTok > 0 || cachedTok > 0 || outTok > 0) && tracker.lastFallbackUsageKey !== usageKey) {
              tracker.lastFallbackUsageKey = usageKey;
              const effectiveModel =
                tracker.activeModelId === FUSION_MODEL_ID
                  ? tracker.activeLeadId ?? ""
                  : tracker.activeModelId ?? "";
              const pricing = effectiveModel
                ? resolveModelPricing(pricingIndex, effectiveModel, tracker.activeSpeed)
                : null;
              const uncachedIn = Math.max(0, inTok - cachedTok);
              const deltaUsd = pricing
                ? computeTokensCostUsd(
                    { inputTokens: uncachedIn, cachedInputTokens: cachedTok, outputTokens: outTok },
                    pricing,
                  )
                : 0;
              tracker.fallback.inputTokens += uncachedIn;
              tracker.fallback.cachedInputTokens += cachedTok;
              tracker.fallback.outputTokens += outTok;
              tracker.fallback.totalCostUsd = roundUsd(tracker.fallback.totalCostUsd + deltaUsd);
              tracker.fallback.messageCount += 1;
              if (pricing) {
                tracker.fallback.hasKnownPricing = true;
                if (!pricing.isFree) tracker.fallback.allFree = false;
              }
              if (effectiveModel) {
                const group = resolveModelDisplayGroup(pricingIndex, effectiveModel);
                tracker.fallback.modelKey = group.key;
                tracker.fallback.modelLabel = group.label;
              }
            }
            snapshot = fallbackSnapshotFrom(tracker);
          }

          const hasUpstreamCost =
            typeof event.usage.totalCostUsd === "number" &&
            Number.isFinite(event.usage.totalCostUsd) &&
            event.usage.totalCostUsd > 0;
          const totalCostUsd = hasUpstreamCost
            ? event.usage.totalCostUsd
            : snapshot?.hasKnownPricing
              ? snapshot.totalCostUsd
              : event.usage.totalCostUsd;

          const enrichedUsage: ProviderUsage =
            totalCostUsd !== undefined ? { ...event.usage, totalCostUsd } : event.usage;
          tracker.lastUsage = enrichedUsage;
          if (snapshot) {
            tracker.lastSnapshot = snapshot;
          }

          listener(
            enrichedUsage === event.usage ? event : { ...event, usage: enrichedUsage },
          );
          emitSessionMetricsIfChanged(listener, event.sessionId, tracker, snapshot);
          return;
        }

        if (event.type === "session.turn") {
          const tracker = trackerFor(event.sessionId);
          if (event.state === "started") {
            tracker.turnStartSnapshot = resolveSnapshot(tracker) ?? tracker.lastSnapshot;
            listener(event);
            return;
          }

          if (event.state === "completed") {
            const afterSnapshot = resolveSnapshot(tracker);
            const delta = diffSessionCostSnapshots(tracker.turnStartSnapshot, afterSnapshot);
            const turnMetrics = buildTurnMetrics(delta);
            tracker.turnStartSnapshot = null;
            if (afterSnapshot) {
              tracker.lastSnapshot = afterSnapshot;
            }
            const mergedMetrics = mergeTurnMetrics(event.metrics, turnMetrics);
            listener(
              mergedMetrics !== event.metrics ? { ...event, metrics: mergedMetrics } : event,
            );

            if (
              afterSnapshot?.hasKnownPricing &&
              tracker.lastUsage &&
              tracker.lastUsage.totalCostUsd !== afterSnapshot.totalCostUsd
            ) {
              tracker.lastUsage = {
                ...tracker.lastUsage,
                totalCostUsd: afterSnapshot.totalCostUsd,
              };
              listener({
                type: "session.usage",
                sessionId: event.sessionId,
                turnId: event.turnId,
                usage: tracker.lastUsage,
              });
            }
            emitSessionMetricsIfChanged(listener, event.sessionId, tracker, afterSnapshot);
            return;
          }

          tracker.turnStartSnapshot = null;
          listener(event);
          return;
        }

        if (event.type === "session.closed") {
          trackers.delete(event.sessionId);
          listener(event);
          return;
        }

        listener(event);
      });
    },
  };
}

export function createDevinProviderController(): DevinProviderController {
  const cliLoader = createCliModelsLoader();
  let cachedIndex: DevinCatalogIndex | null = null;
  let cachedPricingCli: DevinCliModelsOutput | null = null;
  let cachedPricingIndex: ModelPricingIndex = buildPricingIndex(null);
  let lastLaunch: ProviderLaunch | undefined;

  function getPricingIndex(): ModelPricingIndex {
    const cli = cliLoader.getCached();
    if (cli && cli !== cachedPricingCli) {
      cachedPricingCli = cli;
      cachedPricingIndex = buildPricingIndex(cli);
    }
    return cachedPricingIndex;
  }

  const transformer = createDevinTransformer({
    cliLoader,
    getIndex: () => cachedIndex,
    setIndex: (index) => {
      cachedIndex = index;
    },
    getLaunch: () => lastLaunch,
  });

  const acpProvider = runAcpProvider({
    id: DEVIN_PROVIDER_ID,
    label: "Devin",
    description:
      "Devin CLI over ACP with Devin-aligned model families, per-model thinking effort, Speed, and Fusion Lead/Sidekick switching",
    icon: "icon.svg",
    command: ["devin", "acp"],
    transformers: [transformer],
  });

  const registration: ProviderRegistration = {
    ...acpProvider,
    docsUrl: DEVIN_DOCS_URL,
    async connect(request) {
      if (request.launch) {
        lastLaunch = request.launch;
      }
      const warmPricing = cliLoader.getCached()
        ? Promise.resolve()
        : Promise.race([
            cliLoader
              .load({ launch: request.launch })
              .then((cli) => {
                if (cli) {
                  cachedPricingCli = cli;
                  cachedPricingIndex = buildPricingIndex(cli);
                }
              })
              .catch(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, 1_200)),
          ]);
      const [, connection] = await Promise.all([
        preloadNodeSqlite(),
        acpProvider.connect(request),
        warmPricing,
      ]);
      return wrapConnectionWithCostTracking(connection, {
        supportsSessionMetrics: request.capabilities.includes("session.metrics"),
        getPricingIndex,
      });
    },
    installation: {
      installUrl: DEVIN_DOCS_URL,
      async inspect({ launch, signal }) {
        if (!launch?.resolved) return { status: "not_installed" };
        lastLaunch = { command: launch.command, args: launch.args, env: launch.env };
        const version = await readDevinVersion(launch, signal).catch(() => undefined);
        return version ? { status: "installed", version } : { status: "installed" };
      },
    },
    async status({ launch }) {
      if (!launch) {
        return {
          available: false,
          diagnostic: "Install Devin CLI (`devin`) on the daemon host.",
        };
      }
      lastLaunch = launch;
      try {
        await readDevinVersion(launch);
      } catch {
        return {
          available: false,
          diagnostic: "Devin CLI did not respond to `devin --version`.",
        };
      }
      const auth = await readDevinAuthStatus(launch);
      return {
        available: auth.loggedIn,
        diagnostic: auth.summary,
      };
    },
  };

  async function getUiCatalog(options?: { refresh?: boolean }): Promise<DevinUiCatalog> {
    if (!options?.refresh && cachedIndex) {
      return cachedIndex.uiCatalog;
    }
    const cliModels = await cliLoader.load({ launch: lastLaunch, refresh: options?.refresh });
    if (cachedIndex && !options?.refresh) {
      return cachedIndex.uiCatalog;
    }
    if (cachedIndex && cliModels) {
      // Rebuild keeping the exact live ACP model options we already discovered
      const acpOptions: AcpModelOption[] = [
        ...cachedIndex.uiCatalog.models.map((m) => ({ id: m.id, label: m.label })),
        ...(cachedIndex.uiCatalog.fusion?.pairings.map((p) => ({
          id: p.acpModelId,
          label: `Fusion (${cachedIndex!.leadsById.get(p.leadId)?.label ?? p.leadId} + ${cachedIndex!.sidekicksById.get(p.sidekickId)?.label ?? p.sidekickId})`,
        })) ?? []),
      ];
      const defaultAcpModel =
        cachedIndex.defaultModelId === FUSION_MODEL_ID && cachedIndex.uiCatalog.fusion
          ? resolveFusionPairing(
              cachedIndex,
              cachedIndex.uiCatalog.fusion.defaultLeadId,
              cachedIndex.uiCatalog.fusion.defaultSidekickId,
            )?.acpModelId
          : cachedIndex.defaultModelId;
      cachedIndex = buildDevinCatalogIndex({
        acpModels: acpOptions,
        acpDefaultModel: defaultAcpModel,
        cliModels,
      });
      return cachedIndex.uiCatalog;
    }
    if (cliModels) {
      const synthesized = buildDevinCatalogIndex({
        acpModels: synthesizeAcpOptionsFromCli(cliModels),
        cliModels,
      });
      return synthesized.uiCatalog;
    }
    return {
      models: [],
      fusion: null,
      updatedAt: Date.now(),
    };
  }

  return {
    registration,
    getUiCatalog,
  };
}
