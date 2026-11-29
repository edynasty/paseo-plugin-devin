import { execCommand } from "@getpaseo/plugin/server";
import {
  runAcpProvider,
  type AcpConfigureContext,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderConfigState,
  ProviderInstallationLaunch,
  ProviderLaunch,
  ProviderRegistration,
  ProviderSetting,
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

export function createDevinProviderController(): DevinProviderController {
  const cliLoader = createCliModelsLoader();
  let cachedIndex: DevinCatalogIndex | null = null;
  let lastLaunch: ProviderLaunch | undefined;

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
    connect(request) {
      if (request.launch) {
        lastLaunch = request.launch;
      }
      return acpProvider.connect(request);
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
