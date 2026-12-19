import type { ProviderModel, ProviderThinkingOption } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  ADAPTIVE_MODEL_ID,
  FUSION_MODEL_ID,
  type DevinEffortOption,
  type DevinFusionCatalog,
  type DevinFusionLead,
  type DevinFusionPairing,
  type DevinFusionSidekick,
  type DevinSingleModel,
  type DevinSpeedOption,
  type DevinUiCatalog,
} from "../shared/catalog.js";

export const EFFORT_ORDER = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type EffortId = (typeof EFFORT_ORDER)[number];

const EFFORT_LABELS: Readonly<Record<EffortId, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

const SPEED_LABELS: Readonly<Record<string, string>> = {
  standard: "Standard",
  fast: "Fast",
  ultrafast: "Ultrafast",
};

const RECOMMENDED_LIMIT = 14;

export const devinCliVariantSchema = z.object({
  model_uid: z.string(),
  label: z.string(),
  description: z.string().optional(),
  max_context_tokens: z.number().optional(),
  max_output_tokens: z.number().optional(),
  cost_tier: z.string().optional(),
  cost_summary: z.string().optional(),
  is_new: z.boolean().optional(),
  is_beta: z.boolean().optional(),
});

export const devinCliFamilySchema = z.object({
  family_uid: z.string(),
  family_label: z.string(),
  slug: z.string().optional(),
  variants: z.array(devinCliVariantSchema),
});

export const devinCliModelsOutputSchema = z.object({
  families: z.array(devinCliFamilySchema),
});

export type DevinCliVariant = z.infer<typeof devinCliVariantSchema>;
export type DevinCliFamily = z.infer<typeof devinCliFamilySchema>;
export type DevinCliModelsOutput = z.infer<typeof devinCliModelsOutputSchema>;

export interface AcpModelOption {
  readonly id: string;
  readonly label: string;
}

export interface ParsedFusionNativeId {
  readonly leadId: string;
  readonly leadEffort?: EffortId;
  readonly sidekickId: string;
}

export interface DevinCatalogIndex {
  readonly uiCatalog: DevinUiCatalog;
  readonly paseoModels: readonly ProviderModel[];
  readonly defaultModelId?: string;
  readonly defaultThinkingOptionId?: string;
  readonly fusionByKey: ReadonlyMap<string, DevinFusionPairing>;
  readonly fusionByAcpId: ReadonlyMap<string, DevinFusionPairing>;
  readonly leadsById: ReadonlyMap<string, DevinFusionLead>;
  readonly sidekicksById: ReadonlyMap<string, DevinFusionSidekick>;
  readonly singleById: ReadonlyMap<string, DevinSingleModel>;
}

export function stripSpeedSuffix(uid: string): { base: string; speed: "standard" | "fast" | "ultrafast" } {
  if (uid.endsWith("-lightning")) {
    return { base: uid.slice(0, -"-lightning".length), speed: "ultrafast" };
  }
  if (uid.endsWith("-priority")) {
    return { base: uid.slice(0, -"-priority".length), speed: "fast" };
  }
  if (uid.endsWith("-fast")) {
    return { base: uid.slice(0, -"-fast".length), speed: "fast" };
  }
  return { base: uid, speed: "standard" };
}

export function extractEffortSuffix(base: string): { root: string; effort?: EffortId } {
  for (const effort of EFFORT_ORDER) {
    const suffix = `-${effort}`;
    if (base.endsWith(suffix)) {
      return { root: base.slice(0, -suffix.length), effort };
    }
  }
  return { root: base };
}

function extractEffortFromLabel(label: string): EffortId | undefined {
  const tokens = label
    .toLowerCase()
    .replaceAll("thinking", " ")
    .replaceAll("fast", " ")
    .replaceAll("ultrafast", " ")
    .replaceAll("1m", " ")
    .trim()
    .split(/\s+/);
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const token = tokens[i];
    if (token && (EFFORT_ORDER as readonly string[]).includes(token)) {
      return token as EffortId;
    }
  }
  return undefined;
}

interface NonFusionTrackInfo {
  readonly trackKey: string;
  readonly root: string;
  readonly is1m: boolean;
  readonly isThinking: boolean;
  readonly effort?: EffortId;
  readonly speed: "standard" | "fast" | "ultrafast";
}

function parseNonFusionTrack(uid: string): NonFusionTrackInfo {
  const { base: withoutSpeed, speed } = stripSpeedSuffix(uid);
  let cursor = withoutSpeed;
  const is1m = cursor.endsWith("-1m");
  if (is1m) cursor = cursor.slice(0, -"-1m".length);
  const isThinking = cursor.endsWith("-thinking");
  if (isThinking) cursor = cursor.slice(0, -"-thinking".length);
  const { root, effort } = extractEffortSuffix(cursor);
  return {
    trackKey: `${root}|${is1m ? "1m" : ""}|${isThinking ? "th" : ""}`,
    root,
    is1m,
    isThinking,
    effort,
    speed,
  };
}

export function parseFusionNativeModelId(acpModelId: string): ParsedFusionNativeId | null {
  if (!acpModelId.startsWith("fusion-")) return null;
  const rest = acpModelId.slice("fusion-".length);
  const splitIndex = rest.indexOf("-sidekick-");
  if (splitIndex <= 0) return null;
  const leadRaw = rest.slice(0, splitIndex);
  const sidekickRaw = rest.slice(splitIndex + "-sidekick-".length);
  if (!sidekickRaw) return null;

  const { base: leadNoSpeed } = stripSpeedSuffix(leadRaw);
  const { root: leadId, effort: leadEffort } = extractEffortSuffix(leadNoSpeed);
  const { base: sidekickId } = stripSpeedSuffix(sidekickRaw);
  return {
    leadId,
    leadEffort,
    sidekickId,
  };
}

export function fusionPairKey(leadId: string, sidekickId: string): string {
  return `${leadId}::${sidekickId}`;
}

export function effortLabel(id: string): string {
  return (EFFORT_LABELS as Record<string, string>)[id] ?? capitalize(id);
}

export function speedLabel(id: string): string {
  return SPEED_LABELS[id] ?? capitalize(id);
}

function capitalize(value: string): string {
  return value.length > 0 ? value[0].toUpperCase() + value.slice(1) : value;
}

export function formatContextWindow(tokens?: number): string | undefined {
  if (!tokens || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) {
    if (tokens <= 1_048_576) return "1M";
    const rounded = Math.round((tokens / 1_000_000) * 100) / 100;
    return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return `${tokens}`;
}

function cleanSingleModelLabel(
  acpLabel: string,
  uid: string,
  hasSelectableEfforts: boolean,
): string {
  // Devin ACP exposes GLM-5.2 with "High" baked into its base label even though effort is selectable.
  if (uid === "glm-5-2" && acpLabel === "GLM-5.2 High") return "GLM-5.2";
  if (uid === "glm-5-2-1m" && acpLabel === "GLM-5.2 High 1M") return "GLM-5.2 1M";
  if (hasSelectableEfforts) {
    // Strip baked-in default effort words (e.g. "SWE-2.1 Medium" -> "SWE-2.1",
    // "SWE-2 Medium Priority" -> "SWE-2 Priority", "GPT-6.3 Astra Medium Thinking" -> "GPT-6.3 Astra")
    return acpLabel
      .replace(
        /\s+(?:No\s+Thinking|(?:None|Minimal|Low|Medium|High|XHigh|Max)(?:\s+Thinking)?)(?=\s+(?:Priority|Fast|Ultrafast|1M)$|$)/i,
        "",
      )
      .trim();
  }
  return acpLabel;
}

function humanizeSlug(slug: string): string {
  return slug
    .split("-")
    .map((part) => {
      if (part === "gpt") return "GPT";
      if (part === "swe") return "SWE";
      if (part === "glm") return "GLM";
      return capitalize(part);
    })
    .join(" ")
    .replace(/\b(GPT|SWE|GLM) (\d+) (\d+)\b/g, "$1-$2.$3")
    .replace(/\b(Claude [A-Za-z]+) (\d+) (\d+)\b/g, "$1 $2.$3");
}

function cleanSidekickLabel(raw: string): string {
  return raw.replace(/\s+Thinking\b/g, "").trim();
}

function shortenSidekickLabel(label: string): string {
  return cleanSidekickLabel(label)
    .replace(/^Claude\s+/, "")
    .replace(/\s+(Medium|High|Max|Low)$/i, "")
    .trim();
}

function parseFusionAcpName(acpName: string): { leadLabel?: string; sidekickLabel?: string } {
  const match = /^Fusion \((.+?) \+ (.+?)\)$/.exec(acpName.trim());
  if (!match) return {};
  const leadRaw = match[1].trim();
  const sidekickRaw = match[2].trim();
  const leadLabel = leadRaw
    .replace(/\s+(None|Minimal|Low|Medium|High|XHigh|Max)(\s+Thinking)?(\s+Fast)?$/i, "")
    .trim();
  return {
    leadLabel,
    sidekickLabel: cleanSidekickLabel(sidekickRaw),
  };
}

function formatSingleDescription(model: {
  description?: string;
  costTier?: string;
  maxContextTokens?: number;
}): string | undefined {
  if (model.description) return model.description;
  const parts: string[] = [];
  if (model.costTier) parts.push(model.costTier);
  const ctx = formatContextWindow(model.maxContextTokens);
  if (ctx) parts.push(`${ctx} context`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function toThinkingOptions(efforts: readonly DevinEffortOption[]): ProviderThinkingOption[] {
  return efforts.map((effort) => ({ id: effort.id, label: effort.label }));
}

function orderEfforts(efforts: ReadonlySet<EffortId>): DevinEffortOption[] {
  return EFFORT_ORDER.filter((id) => efforts.has(id)).map((id) => ({
    id,
    label: effortLabel(id),
  }));
}

function buildSpeedOptions(speeds: ReadonlySet<"standard" | "fast" | "ultrafast">): DevinSpeedOption[] {
  if (speeds.has("ultrafast")) {
    return [
      { id: "standard", label: speedLabel("standard") },
      { id: "ultrafast", label: speedLabel("ultrafast") },
    ];
  }
  if (speeds.has("fast")) {
    return [
      { id: "standard", label: speedLabel("standard") },
      { id: "fast", label: speedLabel("fast") },
    ];
  }
  return [];
}

/**
 * Combines live `devin acp` model options with `devin models list --format json` metadata
 * to produce a Devin-aligned catalog (clean model families, single Fusion entry with full
 * Lead/Effort/Sidekick/Fast matrix, accurate per-model thinking options, and cost/context info).
 */
export function buildDevinCatalogIndex(input: {
  acpModels: readonly AcpModelOption[];
  acpDefaultModel?: string;
  cliModels?: DevinCliModelsOutput | null;
  now?: number;
}): DevinCatalogIndex {
  const cli = input.cliModels ?? null;
  const variantByUid = new Map<string, { family: DevinCliFamily; variant: DevinCliVariant }>();
  const familyByUid = new Map<string, DevinCliFamily>();

  if (cli) {
    for (const family of cli.families) {
      familyByUid.set(family.family_uid, family);
      for (const variant of family.variants) {
        variantByUid.set(variant.model_uid, { family, variant });
      }
    }
  }

  const singleModels: DevinSingleModel[] = [];
  const fusionAcpOptions: AcpModelOption[] = [];

  for (const option of input.acpModels) {
    if (option.id.startsWith("fusion-")) {
      fusionAcpOptions.push(option);
      continue;
    }

    const cliMatch = variantByUid.get(option.id);
    const track = parseNonFusionTrack(option.id);
    const effortsSet = new Set<EffortId>();
    const speedsSet = new Set<"standard" | "fast" | "ultrafast">(["standard"]);
    let standardCostTier = cliMatch?.variant.cost_tier;
    let fastCostTier: string | undefined;
    let standardCostSummary = cliMatch?.variant.cost_summary;
    let fastCostSummary: string | undefined;
    let hasBareUnlabeledVariant = false;

    if (cliMatch) {
      for (const variant of cliMatch.family.variants) {
        const candidate = parseNonFusionTrack(variant.model_uid);
        if (candidate.trackKey !== track.trackKey) continue;
        speedsSet.add(candidate.speed);
        if (candidate.speed === "standard") {
          if (!standardCostTier && variant.cost_tier) standardCostTier = variant.cost_tier;
          if (!standardCostSummary && variant.cost_summary) {
            standardCostSummary = variant.cost_summary;
          }
        }
        if (candidate.speed !== "standard") {
          if (!fastCostTier && variant.cost_tier) fastCostTier = variant.cost_tier;
          if (!fastCostSummary && variant.cost_summary) {
            fastCostSummary = variant.cost_summary;
          }
        }
        if (candidate.effort) {
          effortsSet.add(candidate.effort);
        } else {
          const labelEffort = extractEffortFromLabel(variant.label);
          if (labelEffort) {
            effortsSet.add(labelEffort);
          } else {
            hasBareUnlabeledVariant = true;
          }
        }
      }
      // Match Devin CLI's SWE-1.7 rule: bare variant alongside a sole `medium` variant maps to `max`.
      if (hasBareUnlabeledVariant && effortsSet.size === 1 && effortsSet.has("medium")) {
        effortsSet.add("max");
      }
    }

    const efforts = effortsSet.size >= 2 ? orderEfforts(effortsSet) : [];
    const rawDefaultEffort =
      track.effort ?? (cliMatch ? extractEffortFromLabel(cliMatch.variant.label) : undefined);
    const defaultEffort =
      efforts.length > 0
        ? efforts.some((item) => item.id === rawDefaultEffort)
          ? rawDefaultEffort
          : efforts[0].id
        : undefined;
    const speeds = buildSpeedOptions(speedsSet);
    const cleanLabel = cleanSingleModelLabel(option.label, option.id, efforts.length >= 2);
    const nonAdaptiveCount = singleModels.filter((m) => m.id !== ADAPTIVE_MODEL_ID).length;
    const section: DevinSingleModel["section"] =
      option.id === ADAPTIVE_MODEL_ID
        ? "special"
        : nonAdaptiveCount < RECOMMENDED_LIMIT
          ? "recommended"
          : "other";

    singleModels.push({
      id: option.id,
      familyUid: cliMatch?.family.family_uid ?? track.root,
      label: cleanLabel,
      description: cliMatch?.variant.description,
      section,
      maxContextTokens: cliMatch?.variant.max_context_tokens,
      costTier: standardCostTier,
      fastCostTier,
      standardCostSummary,
      fastCostSummary,
      efforts,
      defaultEffort,
      speeds,
      defaultSpeed: speeds.length > 0 ? "standard" : undefined,
      isNew: cliMatch?.variant.is_new || undefined,
      isBeta: cliMatch?.variant.is_beta || undefined,
    });
  }

  // Build Fusion catalog from live ACP fusion models enriched with CLI JSON variants
  const fusionFamily = familyByUid.get("fusion");
  const fusionCatalog = buildFusionCatalog({
    fusionAcpOptions,
    acpDefaultModel: input.acpDefaultModel,
    fusionFamily,
    familyByUid,
    variantByUid,
  });

  // Build lookup indexes
  const fusionByKey = new Map<string, DevinFusionPairing>();
  const fusionByAcpId = new Map<string, DevinFusionPairing>();
  const leadsById = new Map<string, DevinFusionLead>();
  const sidekicksById = new Map<string, DevinFusionSidekick>();
  const singleById = new Map<string, DevinSingleModel>();

  for (const model of singleModels) {
    singleById.set(model.id, model);
  }
  if (fusionCatalog) {
    for (const lead of fusionCatalog.leads) {
      leadsById.set(lead.id, lead);
    }
    for (const sidekick of fusionCatalog.sidekicks) {
      sidekicksById.set(sidekick.id, sidekick);
    }
    for (const pairing of fusionCatalog.pairings) {
      fusionByKey.set(fusionPairKey(pairing.leadId, pairing.sidekickId), pairing);
      fusionByAcpId.set(pairing.acpModelId, pairing);
    }
  }

  // Build Paseo ProviderModel list: Adaptive, Fusion (single clean entry), then non-Fusion families
  const paseoModels: ProviderModel[] = [];
  const adaptive = singleModels.find((m) => m.id === ADAPTIVE_MODEL_ID);
  if (adaptive) {
    paseoModels.push(toPaseoModel(adaptive));
  }
  if (fusionCatalog) {
    const defaultLead =
      leadsById.get(fusionCatalog.defaultLeadId) ?? fusionCatalog.leads[0];
    const unionEfforts = collectUnionFusionEfforts(fusionCatalog.leads);
    const fusionEfforts =
      defaultLead && defaultLead.efforts.length > 0 ? defaultLead.efforts : unionEfforts;
    paseoModels.push({
      id: FUSION_MODEL_ID,
      label: "Fusion",
      description: fusionCatalog.description,
      contextWindowMaxTokens: defaultLead?.maxContextTokens,
      thinkingOptions: toThinkingOptions(fusionEfforts),
      defaultThinkingOptionId: defaultLead?.defaultEffort ?? fusionEfforts[0]?.id,
    });
  }
  for (const model of singleModels) {
    if (model.id === ADAPTIVE_MODEL_ID) continue;
    paseoModels.push(toPaseoModel(model));
  }

  const defaultModelId = input.acpDefaultModel?.startsWith("fusion-")
    ? fusionCatalog
      ? FUSION_MODEL_ID
      : input.acpDefaultModel
    : input.acpDefaultModel;

  const defaultModelEntry = paseoModels.find((m) => m.id === defaultModelId);
  const defaultThinkingOptionId = defaultModelEntry?.defaultThinkingOptionId;

  return {
    uiCatalog: {
      models: singleModels,
      fusion: fusionCatalog,
      defaultModelId,
      updatedAt: input.now ?? Date.now(),
    },
    paseoModels,
    defaultModelId,
    defaultThinkingOptionId,
    fusionByKey,
    fusionByAcpId,
    leadsById,
    sidekicksById,
    singleById,
  };
}

function toPaseoModel(model: DevinSingleModel): ProviderModel {
  return {
    id: model.id,
    label: model.label,
    description: formatSingleDescription(model),
    contextWindowMaxTokens: model.maxContextTokens,
    thinkingOptions: toThinkingOptions(model.efforts),
    defaultThinkingOptionId: model.defaultEffort,
  };
}

function collectUnionFusionEfforts(leads: readonly DevinFusionLead[]): DevinEffortOption[] {
  const set = new Set<EffortId>();
  for (const lead of leads) {
    for (const effort of lead.efforts) {
      set.add(effort.id as EffortId);
    }
  }
  return orderEfforts(set);
}

function buildFusionCatalog(input: {
  fusionAcpOptions: readonly AcpModelOption[];
  acpDefaultModel?: string;
  fusionFamily?: DevinCliFamily;
  familyByUid: ReadonlyMap<string, DevinCliFamily>;
  variantByUid: ReadonlyMap<string, { family: DevinCliFamily; variant: DevinCliVariant }>;
}): DevinFusionCatalog | null {
  if (input.fusionAcpOptions.length === 0) return null;

  // Index all CLI fusion variants by (leadId, sidekickId) for exact efforts, fast availability, and costs
  const cliVariantsByPair = new Map<
    string,
    {
      efforts: Set<EffortId>;
      supportsFast: boolean;
      standardCostByEffort: Map<string, string>;
      fastCostByEffort: Map<string, string>;
      standardTierByEffort: Map<string, string>;
      fastTierByEffort: Map<string, string>;
      anyStandardCost?: string;
      anyFastCost?: string;
      anyStandardTier?: string;
      anyFastTier?: string;
    }
  >();

  if (input.fusionFamily) {
    for (const variant of input.fusionFamily.variants) {
      const parsed = parseFusionNativeModelId(variant.model_uid);
      if (!parsed) continue;
      const rest = variant.model_uid.slice("fusion-".length);
      const splitIndex = rest.indexOf("-sidekick-");
      const leadRaw = rest.slice(0, splitIndex);
      const sidekickRaw = rest.slice(splitIndex + "-sidekick-".length);
      const leadSpeed = stripSpeedSuffix(leadRaw).speed;
      const sidekickSpeed = stripSpeedSuffix(sidekickRaw).speed;
      const isFast = leadSpeed !== "standard" || sidekickSpeed !== "standard";

      const key = fusionPairKey(parsed.leadId, parsed.sidekickId);
      let bucket = cliVariantsByPair.get(key);
      if (!bucket) {
        bucket = {
          efforts: new Set<EffortId>(),
          supportsFast: false,
          standardCostByEffort: new Map(),
          fastCostByEffort: new Map(),
          standardTierByEffort: new Map(),
          fastTierByEffort: new Map(),
        };
        cliVariantsByPair.set(key, bucket);
      }
      if (parsed.leadEffort) bucket.efforts.add(parsed.leadEffort);
      if (isFast) {
        bucket.supportsFast = true;
        if (variant.cost_summary) {
          bucket.anyFastCost ??= variant.cost_summary;
          if (parsed.leadEffort) bucket.fastCostByEffort.set(parsed.leadEffort, variant.cost_summary);
        }
        if (variant.cost_tier) {
          bucket.anyFastTier ??= variant.cost_tier;
          if (parsed.leadEffort) bucket.fastTierByEffort.set(parsed.leadEffort, variant.cost_tier);
        }
      } else {
        if (variant.cost_summary) {
          bucket.anyStandardCost ??= variant.cost_summary;
          if (parsed.leadEffort) {
            bucket.standardCostByEffort.set(parsed.leadEffort, variant.cost_summary);
          }
        }
        if (variant.cost_tier) {
          bucket.anyStandardTier ??= variant.cost_tier;
          if (parsed.leadEffort) {
            bucket.standardTierByEffort.set(parsed.leadEffort, variant.cost_tier);
          }
        }
      }
    }
  }

  const leadOrder: string[] = [];
  const leadMeta = new Map<
    string,
    {
      label: string;
      maxContextTokens?: number;
      costTier?: string;
      efforts: Set<EffortId>;
      defaultEffort?: EffortId;
      sidekickIds: string[];
    }
  >();
  const sidekickOrder: string[] = [];
  const sidekickMeta = new Map<string, DevinFusionSidekick>();
  const pairings: DevinFusionPairing[] = [];

  for (const option of input.fusionAcpOptions) {
    const parsed = parseFusionNativeModelId(option.id);
    if (!parsed) continue;
    const { leadId, leadEffort, sidekickId } = parsed;
    const parsedName = parseFusionAcpName(option.label);

    const leadFamily = input.familyByUid.get(leadId);
    const leadLabel =
      leadFamily?.family_label ?? parsedName.leadLabel ?? humanizeSlug(leadId);
    const leadContext = leadFamily?.variants[0]?.max_context_tokens;
    const leadCostTier = leadFamily?.variants[0]?.cost_tier;

    let leadEntry = leadMeta.get(leadId);
    if (!leadEntry) {
      leadOrder.push(leadId);
      leadEntry = {
        label: leadLabel,
        maxContextTokens: leadContext,
        costTier: leadCostTier,
        efforts: new Set<EffortId>(),
        defaultEffort: leadEffort,
        sidekickIds: [],
      };
      leadMeta.set(leadId, leadEntry);
    }
    if (!leadEntry.sidekickIds.includes(sidekickId)) {
      leadEntry.sidekickIds.push(sidekickId);
    }

    const pairKey = fusionPairKey(leadId, sidekickId);
    const pairCli = cliVariantsByPair.get(pairKey);
    if (pairCli) {
      for (const eff of pairCli.efforts) leadEntry.efforts.add(eff);
    } else if (leadEffort) {
      leadEntry.efforts.add(leadEffort);
    }

    if (!sidekickMeta.has(sidekickId)) {
      sidekickOrder.push(sidekickId);
      const skVariant = input.variantByUid.get(sidekickId)?.variant;
      const skLabel = cleanSidekickLabel(
        parsedName.sidekickLabel ?? skVariant?.label ?? humanizeSlug(sidekickId),
      );
      sidekickMeta.set(sidekickId, {
        id: sidekickId,
        label: skLabel,
        shortLabel: shortenSidekickLabel(skLabel),
        costTier: skVariant?.cost_tier,
      });
    }

    const acpVariant = input.variantByUid.get(option.id)?.variant;
    pairings.push({
      leadId,
      sidekickId,
      acpModelId: option.id,
      supportsFast: pairCli?.supportsFast ?? false,
      standardCostTier:
        (leadEffort ? pairCli?.standardTierByEffort.get(leadEffort) : undefined) ??
        pairCli?.anyStandardTier ??
        acpVariant?.cost_tier ??
        leadCostTier,
      fastCostTier:
        (leadEffort ? pairCli?.fastTierByEffort.get(leadEffort) : undefined) ??
        pairCli?.anyFastTier ??
        acpVariant?.cost_tier ??
        leadCostTier,
      standardCostSummary:
        (leadEffort ? pairCli?.standardCostByEffort.get(leadEffort) : undefined) ??
        pairCli?.anyStandardCost ??
        acpVariant?.cost_summary,
      fastCostSummary:
        (leadEffort ? pairCli?.fastCostByEffort.get(leadEffort) : undefined) ??
        pairCli?.anyFastCost,
    });
  }

  if (leadOrder.length === 0 || pairings.length === 0) return null;

  const leads: DevinFusionLead[] = leadOrder.map((leadId) => {
    const entry = leadMeta.get(leadId)!;
    const ordered = entry.efforts.size >= 2 ? orderEfforts(entry.efforts) : [];
    const fixedEffortLabel =
      ordered.length === 0 && entry.defaultEffort ? effortLabel(entry.defaultEffort) : undefined;
    return {
      id: leadId,
      label: entry.label,
      maxContextTokens: entry.maxContextTokens,
      costTier: entry.costTier,
      efforts: ordered,
      defaultEffort:
        ordered.length > 0
          ? ordered.some((item) => item.id === entry.defaultEffort)
            ? entry.defaultEffort
            : ordered[0].id
          : undefined,
      fixedEffortLabel,
      sidekickIds: entry.sidekickIds,
      defaultSidekickId: entry.sidekickIds[0],
    };
  });

  const sidekicks = sidekickOrder.map((id) => sidekickMeta.get(id)!);

  const defaultParsed = input.acpDefaultModel
    ? parseFusionNativeModelId(input.acpDefaultModel)
    : null;
  const preferredDefaultLead =
    (defaultParsed && leadMeta.has(defaultParsed.leadId) ? defaultParsed.leadId : undefined) ??
    leads.find((lead) => lead.efforts.length > 0)?.id ??
    leads[0].id;
  const preferredDefaultLeadObj = leads.find((lead) => lead.id === preferredDefaultLead) ?? leads[0];
  const preferredDefaultSidekick =
    defaultParsed &&
    defaultParsed.leadId === preferredDefaultLeadObj.id &&
    preferredDefaultLeadObj.sidekickIds.includes(defaultParsed.sidekickId)
      ? defaultParsed.sidekickId
      : preferredDefaultLeadObj.defaultSidekickId;

  return {
    description: "Pairs frontier intelligence with cost-efficient execution",
    defaultLeadId: preferredDefaultLeadObj.id,
    defaultSidekickId: preferredDefaultSidekick,
    leads,
    sidekicks,
    pairings,
  };
}

export function resolveFusionPairing(
  index: DevinCatalogIndex,
  leadId?: string | null,
  sidekickId?: string | null,
): DevinFusionPairing | null {
  const fusion = index.uiCatalog.fusion;
  if (!fusion) return null;

  const resolvedLead =
    (leadId ? index.leadsById.get(leadId) : undefined) ??
    index.leadsById.get(fusion.defaultLeadId) ??
    fusion.leads[0];
  if (!resolvedLead) return null;

  const resolvedSidekickId =
    sidekickId && resolvedLead.sidekickIds.includes(sidekickId)
      ? sidekickId
      : resolvedLead.defaultSidekickId;

  return (
    index.fusionByKey.get(fusionPairKey(resolvedLead.id, resolvedSidekickId)) ??
    fusion.pairings.find((p) => p.leadId === resolvedLead.id) ??
    fusion.pairings[0] ??
    null
  );
}
