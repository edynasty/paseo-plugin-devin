import {
  type PluginComposerItemProps,
  useComposer,
  useRpc,
} from "@getpaseo/plugin/client";
import {
  Action,
  Icon,
  Modal,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  ADAPTIVE_MODEL_ID,
  DEVIN_PROVIDER_ID,
  FUSION_MODEL_ID,
  OPTION_FUSION_LEAD,
  OPTION_FUSION_SIDEKICK,
  OPTION_SPEED,
  devinCatalogRpc,
  type DevinFusionCatalog,
  type DevinFusionPairing,
  type DevinSingleModel,
  type DevinUiCatalog,
} from "../shared/catalog.js";

interface CostCell {
  readonly label: string;
  readonly shortLabel: string;
  readonly rate: string;
  readonly raw: string;
}

interface ParsedCostBreakdown {
  readonly primary: readonly CostCell[];
  readonly sidekick: readonly CostCell[];
  readonly sidekickIsFree: boolean;
}

type CostTierKind = "free" | "low" | "med" | "high" | "unknown";

interface CostTierStyle {
  readonly kind: CostTierKind;
  readonly shortLabel: string;
  readonly fullLabel: string;
  readonly textColor: string;
  readonly bgColor: string;
  readonly borderColor: string;
}

function withAlpha(color: string, alpha: number, fallback: string): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const hex = color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
    const a = Math.round(clamped * 255)
      .toString(16)
      .padStart(2, "0");
    return `${hex}${a}`;
  }
  if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
    const r = hex[1];
    const g = hex[2];
    const b = hex[3];
    const a = Math.round(clamped * 255)
      .toString(16)
      .padStart(2, "0");
    return `#${r}${r}${g}${g}${b}${b}${a}`;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(hex);
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${clamped})`;
  }
  return fallback;
}

function getCostTierStyle(
  rawTier: string | undefined,
  theme: PluginComposerItemProps["theme"],
): CostTierStyle | null {
  if (!rawTier || !rawTier.trim()) return null;
  const lower = rawTier.trim().toLowerCase();
  if (lower === "free") {
    return {
      kind: "free",
      shortLabel: "Free",
      fullLabel: "Free",
      textColor: theme.colors.statusSuccess,
      bgColor: withAlpha(theme.colors.statusSuccess, 0.14, theme.colors.surface2),
      borderColor: withAlpha(theme.colors.statusSuccess, 0.3, theme.colors.border),
    };
  }
  if (lower.startsWith("low")) {
    return {
      kind: "low",
      shortLabel: "Low",
      fullLabel: "Low cost",
      textColor: theme.colors.foregroundMuted,
      bgColor: theme.colors.surface2,
      borderColor: theme.colors.border,
    };
  }
  if (lower.startsWith("med")) {
    return {
      kind: "med",
      shortLabel: "Med",
      fullLabel: "Med cost",
      textColor: theme.colors.statusWarning,
      bgColor: withAlpha(theme.colors.statusWarning, 0.14, theme.colors.surface2),
      borderColor: withAlpha(theme.colors.statusWarning, 0.32, theme.colors.border),
    };
  }
  if (lower.startsWith("high")) {
    return {
      kind: "high",
      shortLabel: "High",
      fullLabel: "High cost",
      textColor: theme.colors.statusDanger,
      bgColor: withAlpha(theme.colors.statusDanger, 0.12, theme.colors.surface2),
      borderColor: withAlpha(theme.colors.statusDanger, 0.28, theme.colors.border),
    };
  }
  return {
    kind: "unknown",
    shortLabel: rawTier.trim(),
    fullLabel: rawTier.trim(),
    textColor: theme.colors.foregroundMuted,
    bgColor: theme.colors.surface2,
    borderColor: theme.colors.border,
  };
}

function formatContextLabel(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    if (tokens <= 1_048_576) return "1M context";
    const millions = Math.round((tokens / 1_000_000) * 100) / 100;
    return `${millions % 1 === 0 ? millions.toFixed(0) : millions}M context`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K context`;
  return `${tokens} context`;
}

function shortenRateLabel(rawLabel: string): string {
  const lower = rawLabel.toLowerCase();
  if (lower.includes("cached")) return "Cached";
  if (lower.includes("output")) return "Output";
  if (lower.includes("input")) return "Input";
  return rawLabel;
}

function parseCostParts(segment: string, stripSidekickPrefix: boolean): CostCell[] {
  const trimmed = segment.trim();
  if (!trimmed || /^free$/i.test(trimmed)) return [];
  const cells: CostCell[] = [];
  for (const part of trimmed.split("·")) {
    const item = part.trim();
    const match = /^(\$[\d.]+)\s*\/\s*1M\s+(.+)$/i.exec(item);
    if (match) {
      const rate = match[1];
      const rawLabel = stripSidekickPrefix
        ? match[2].trim().replace(/^sidekick\s+/i, "")
        : match[2].trim();
      cells.push({
        label: rawLabel,
        shortLabel: shortenRateLabel(rawLabel),
        rate,
        raw: `${rate} / 1M`,
      });
    }
  }
  return cells;
}

function parseCostSummary(summary?: string): ParsedCostBreakdown | null {
  if (!summary) return null;
  const sidekickColon = /·\s*Sidekick:\s*/i.exec(summary);
  if (sidekickColon) {
    const leadSegment = summary.slice(0, sidekickColon.index);
    const sidekickSegment = summary.slice(sidekickColon.index + sidekickColon[0].length).trim();
    const sidekickIsFree = /^free$/i.test(sidekickSegment);
    return {
      primary: parseCostParts(leadSegment, false),
      sidekick: sidekickIsFree ? [] : parseCostParts(sidekickSegment, true),
      sidekickIsFree,
    };
  }

  const primaryParts: string[] = [];
  const sidekickParts: string[] = [];
  for (const part of summary.split("·")) {
    const item = part.trim();
    if (!item) continue;
    if (/\bsidekick\b/i.test(item)) {
      sidekickParts.push(item);
    } else {
      primaryParts.push(item);
    }
  }
  const primary = parseCostParts(primaryParts.join(" · "), false);
  const sidekick = parseCostParts(sidekickParts.join(" · "), true);
  if (primary.length === 0 && sidekick.length === 0) return null;
  return {
    primary,
    sidekick,
    sidekickIsFree: false,
  };
}

function compactInOutSummary(summary?: string, isFreeFallback?: boolean): string | null {
  const parsed = parseCostSummary(summary);
  if (parsed && parsed.primary.length > 0) {
    const input = parsed.primary.find((c) => c.shortLabel === "Input")?.rate;
    const output = parsed.primary.find((c) => c.shortLabel === "Output")?.rate;
    if (input && output) return `${input}/${output}`;
    if (input) return input;
  }
  if (isFreeFallback) return "Free";
  return null;
}

function buildSpeedPriceComparison(options: {
  standardCostSummary?: string;
  fastCostSummary?: string;
  standardIsFree?: boolean;
  speedId: string;
}): string {
  const std = compactInOutSummary(options.standardCostSummary, options.standardIsFree);
  const fast = compactInOutSummary(options.fastCostSummary, false);
  const modeLabel = options.speedId === "ultrafast" ? "Ultrafast" : "Fast";
  if (std && fast && std !== fast) {
    return `${std} → ${fast} / 1M`;
  }
  if (fast) {
    return `${modeLabel}: ${fast} / 1M`;
  }
  return options.speedId === "ultrafast"
    ? "Lower latency at higher pricing"
    : "Higher speed at higher pricing";
}

function effortTitle(id?: string | null): string | null {
  if (!id) return null;
  if (id === "xhigh") return "XHigh";
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function speedTitle(id?: string | null): string | null {
  if (!id || id === "standard") return null;
  if (id === "ultrafast") return "Ultrafast";
  if (id === "fast") return "Fast";
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function findFusionPairing(
  fusion: DevinFusionCatalog | null,
  leadId: string,
  sidekickId: string,
): DevinFusionPairing | null {
  if (!fusion) return null;
  return (
    fusion.pairings.find((p) => p.leadId === leadId && p.sidekickId === sidekickId) ??
    fusion.pairings.find((p) => p.leadId === leadId) ??
    fusion.pairings[0] ??
    null
  );
}

function summarizeTriggerTitle(
  catalog: DevinUiCatalog | undefined,
  agent: {
    readonly model: string | null;
    readonly thinking: string | null;
    readonly options: Readonly<Record<string, unknown>>;
  },
): { title: string; icon: string } {
  const modelId = agent.model ?? catalog?.defaultModelId ?? null;
  const effort = effortTitle(agent.thinking);
  const speed = speedTitle(
    typeof agent.options[OPTION_SPEED] === "string" ? agent.options[OPTION_SPEED] : null,
  );

  if (modelId === FUSION_MODEL_ID || modelId?.startsWith("fusion-")) {
    const fusion = catalog?.fusion ?? null;
    const rawLead =
      typeof agent.options[OPTION_FUSION_LEAD] === "string"
        ? agent.options[OPTION_FUSION_LEAD]
        : fusion?.defaultLeadId;
    const rawSidekick =
      typeof agent.options[OPTION_FUSION_SIDEKICK] === "string"
        ? agent.options[OPTION_FUSION_SIDEKICK]
        : fusion?.defaultSidekickId;
    const leadLabel = fusion?.leads.find((l) => l.id === rawLead)?.label;
    const sidekickShort = fusion?.sidekicks.find((s) => s.id === rawSidekick)?.shortLabel;
    const parts: string[] = [];
    if (leadLabel && sidekickShort) {
      parts.push(`Fusion: ${leadLabel} + ${sidekickShort}`);
    } else if (leadLabel) {
      parts.push(`Fusion: ${leadLabel}`);
    } else {
      parts.push("Fusion");
    }
    if (effort) parts.push(effort);
    if (speed) parts.push(speed);
    return { title: parts.join(" · "), icon: "Layers" };
  }

  if (modelId === ADAPTIVE_MODEL_ID) {
    return { title: "Adaptive", icon: "Sparkles" };
  }

  const single = catalog?.models.find((m) => m.id === modelId);
  if (single) {
    const parts = [single.label];
    if (effort && single.efforts.length > 0) parts.push(effort);
    if (speed) parts.push(speed);
    return { title: parts.join(" · "), icon: "SlidersHorizontal" };
  }

  return { title: "Devin Models", icon: "SlidersHorizontal" };
}

export function DevinModelPickerItem({ theme, layout }: PluginComposerItemProps) {
  const composer = useComposer();
  const fetchCatalog = useRpc(devinCatalogRpc);
  const toast = useToast();
  const isDevin = composer.agent.provider === DEVIN_PROVIDER_ID;

  const [open, setOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [search, setSearch] = useState("");

  // Draft selection inside the modal
  const [selectedId, setSelectedId] = useState<string>(FUSION_MODEL_ID);
  const [selectedLeadId, setSelectedLeadId] = useState<string>("");
  const [selectedSidekickId, setSelectedSidekickId] = useState<string>("");
  const [selectedEffort, setSelectedEffort] = useState<string | null>(null);
  const [selectedSpeed, setSelectedSpeed] = useState<string>("standard");

  const catalogQuery = useQuery({
    queryKey: ["devin-provider", "catalog"],
    queryFn: () => fetchCatalog({}),
    enabled: isDevin,
    staleTime: 60_000,
  });

  const catalog = catalogQuery.data;
  const hydratedRef = useRef(false);

  const liveModelId = useMemo(() => {
    const raw = composer.agent.model ?? catalog?.defaultModelId ?? null;
    if (!raw) return null;
    if (raw === FUSION_MODEL_ID || raw.startsWith("fusion-")) return FUSION_MODEL_ID;
    return raw;
  }, [composer.agent.model, catalog?.defaultModelId]);

  // Hydrate modal draft state once per open (and once catalog arrives) without clobbering edits
  useEffect(() => {
    if (!open) {
      hydratedRef.current = false;
      return;
    }
    if (!catalog || hydratedRef.current) return;
    hydratedRef.current = true;
    const currentModel = composer.agent.model ?? catalog.defaultModelId ?? ADAPTIVE_MODEL_ID;
    const isFusion = currentModel === FUSION_MODEL_ID || currentModel.startsWith("fusion-");
    setSelectedId(isFusion && catalog.fusion ? FUSION_MODEL_ID : currentModel);

    if (catalog.fusion) {
      const optLead =
        typeof composer.agent.options[OPTION_FUSION_LEAD] === "string"
          ? composer.agent.options[OPTION_FUSION_LEAD]
          : undefined;
      const optSidekick =
        typeof composer.agent.options[OPTION_FUSION_SIDEKICK] === "string"
          ? composer.agent.options[OPTION_FUSION_SIDEKICK]
          : undefined;
      const lead =
        catalog.fusion.leads.find((l) => l.id === optLead) ??
        catalog.fusion.leads.find((l) => l.id === catalog.fusion!.defaultLeadId) ??
        catalog.fusion.leads[0];
      const sidekickId =
        optSidekick && lead?.sidekickIds.includes(optSidekick)
          ? optSidekick
          : lead?.defaultSidekickId ?? catalog.fusion.defaultSidekickId;
      setSelectedLeadId(lead?.id ?? "");
      setSelectedSidekickId(sidekickId);

      if (isFusion) {
        const eff =
          composer.agent.thinking && lead?.efforts.some((e) => e.id === composer.agent.thinking)
            ? composer.agent.thinking
            : lead?.defaultEffort ?? null;
        setSelectedEffort(eff);
      }
    }

    if (!isFusion) {
      const single = catalog.models.find((m) => m.id === currentModel);
      if (single) {
        const eff =
          composer.agent.thinking && single.efforts.some((e) => e.id === composer.agent.thinking)
            ? composer.agent.thinking
            : single.defaultEffort ?? null;
        setSelectedEffort(eff);
      } else {
        setSelectedEffort(null);
      }
    }

    const optSpeed =
      typeof composer.agent.options[OPTION_SPEED] === "string"
        ? composer.agent.options[OPTION_SPEED]
        : "standard";
    setSelectedSpeed(optSpeed);
  }, [open, catalog, composer.agent.model, composer.agent.thinking, composer.agent.options]);

  const handleSelectFamily = useCallback(
    (id: string) => {
      setSelectedId(id);
      if (!catalog) return;
      if (id === FUSION_MODEL_ID && catalog.fusion) {
        const lead =
          catalog.fusion.leads.find((l) => l.id === selectedLeadId) ??
          catalog.fusion.leads.find((l) => l.id === catalog.fusion!.defaultLeadId) ??
          catalog.fusion.leads[0];
        if (lead) {
          setSelectedLeadId(lead.id);
          const sidekick = lead.sidekickIds.includes(selectedSidekickId)
            ? selectedSidekickId
            : lead.defaultSidekickId;
          setSelectedSidekickId(sidekick);
          const nextEffort =
            selectedEffort && lead.efforts.some((e) => e.id === selectedEffort)
              ? selectedEffort
              : lead.defaultEffort ?? null;
          setSelectedEffort(nextEffort);
          const pairing = findFusionPairing(catalog.fusion, lead.id, sidekick);
          if (!pairing?.supportsFast && selectedSpeed !== "standard") {
            setSelectedSpeed("standard");
          }
        }
        return;
      }

      const single = catalog.models.find((m) => m.id === id);
      if (!single) return;
      const nextEffort =
        selectedEffort && single.efforts.some((e) => e.id === selectedEffort)
          ? selectedEffort
          : single.defaultEffort ?? null;
      setSelectedEffort(nextEffort);
      const hasCurrentSpeed = single.speeds.some((s) => s.id === selectedSpeed);
      setSelectedSpeed(hasCurrentSpeed ? selectedSpeed : "standard");
    },
    [catalog, selectedLeadId, selectedSidekickId, selectedEffort, selectedSpeed],
  );

  const handleSelectLead = useCallback(
    (leadId: string) => {
      setSelectedLeadId(leadId);
      const fusion = catalog?.fusion;
      if (!fusion) return;
      const lead = fusion.leads.find((l) => l.id === leadId);
      if (!lead) return;
      const nextSidekick = lead.sidekickIds.includes(selectedSidekickId)
        ? selectedSidekickId
        : lead.defaultSidekickId;
      setSelectedSidekickId(nextSidekick);
      const nextEffort =
        selectedEffort && lead.efforts.some((e) => e.id === selectedEffort)
          ? selectedEffort
          : lead.defaultEffort ?? null;
      setSelectedEffort(nextEffort);
      const pairing = findFusionPairing(fusion, lead.id, nextSidekick);
      if (!pairing?.supportsFast) {
        setSelectedSpeed("standard");
      }
    },
    [catalog, selectedSidekickId, selectedEffort],
  );

  const handleSelectSidekick = useCallback(
    (sidekickId: string) => {
      setSelectedSidekickId(sidekickId);
      const fusion = catalog?.fusion;
      if (!fusion) return;
      const pairing = findFusionPairing(fusion, selectedLeadId, sidekickId);
      if (!pairing?.supportsFast) {
        setSelectedSpeed("standard");
      }
    },
    [catalog, selectedLeadId],
  );

  const handleApply = useCallback(async () => {
    if (!catalog) return;
    setApplying(true);
    try {
      if (selectedId === FUSION_MODEL_ID && catalog.fusion) {
        const lead =
          catalog.fusion.leads.find((l) => l.id === selectedLeadId) ?? catalog.fusion.leads[0];
        const sidekickId =
          lead && lead.sidekickIds.includes(selectedSidekickId)
            ? selectedSidekickId
            : lead?.defaultSidekickId ?? catalog.fusion.defaultSidekickId;
        const pairing = lead ? findFusionPairing(catalog.fusion, lead.id, sidekickId) : null;
        const fastSupported = pairing?.supportsFast ?? false;
        const effectiveSpeed = fastSupported && selectedSpeed === "fast" ? "fast" : "standard";

        if (composer.agent.model !== FUSION_MODEL_ID) {
          await composer.setModel(FUSION_MODEL_ID);
        }
        await composer.setOptions({
          [OPTION_FUSION_LEAD]: lead?.id ?? catalog.fusion.defaultLeadId,
          [OPTION_FUSION_SIDEKICK]: sidekickId,
          ...(fastSupported ? { [OPTION_SPEED]: effectiveSpeed } : {}),
        });
        if (lead && lead.efforts.length > 0 && selectedEffort) {
          await composer.setThinking(selectedEffort);
        }
      } else {
        const single = catalog.models.find((m) => m.id === selectedId);
        if (!single) return;
        if (composer.agent.model !== single.id) {
          await composer.setModel(single.id);
        }
        if (single.efforts.length > 0 && selectedEffort) {
          await composer.setThinking(selectedEffort);
        }
        const optionsPatch: Record<string, string | null> = {};
        if (composer.context !== "agent") {
          optionsPatch[OPTION_FUSION_LEAD] = null;
          optionsPatch[OPTION_FUSION_SIDEKICK] = null;
        }
        if (single.speeds.length > 0) {
          const validSpeed = single.speeds.some((s) => s.id === selectedSpeed)
            ? selectedSpeed
            : "standard";
          optionsPatch[OPTION_SPEED] = validSpeed;
        } else if (composer.context !== "agent") {
          optionsPatch[OPTION_SPEED] = null;
        }
        if (Object.keys(optionsPatch).length > 0) {
          await composer.setOptions(optionsPatch);
        }
      }
      setOpen(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(message);
    } finally {
      setApplying(false);
    }
  }, [
    catalog,
    composer,
    selectedId,
    selectedLeadId,
    selectedSidekickId,
    selectedEffort,
    selectedSpeed,
    toast,
  ]);

  const handleRefresh = useCallback(async () => {
    try {
      await fetchCatalog({ refresh: true });
      await catalogQuery.refetch();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [fetchCatalog, catalogQuery, toast]);

  const trigger = useMemo(
    () => summarizeTriggerTitle(catalog, composer.agent),
    [catalog, composer.agent],
  );

  const normalizedQuery = search.trim().toLowerCase();
  const filteredModels = useMemo(() => {
    const all = catalog?.models ?? [];
    if (!normalizedQuery) return all;
    return all.filter(
      (m) =>
        m.label.toLowerCase().includes(normalizedQuery) ||
        m.id.toLowerCase().includes(normalizedQuery) ||
        (m.costTier ?? "").toLowerCase().includes(normalizedQuery),
    );
  }, [catalog, normalizedQuery]);

  const showAdaptive = useMemo(
    () => filteredModels.some((m) => m.id === ADAPTIVE_MODEL_ID),
    [filteredModels],
  );
  const showFusion = useMemo(() => {
    if (!catalog?.fusion) return false;
    if (!normalizedQuery) return true;
    return (
      "fusion".includes(normalizedQuery) ||
      catalog.fusion.leads.some((l) => l.label.toLowerCase().includes(normalizedQuery)) ||
      catalog.fusion.sidekicks.some((s) => s.label.toLowerCase().includes(normalizedQuery))
    );
  }, [catalog, normalizedQuery]);

  const recommendedModels = useMemo(
    () => filteredModels.filter((m) => m.section === "recommended"),
    [filteredModels],
  );
  const otherModels = useMemo(
    () => filteredModels.filter((m) => m.section === "other"),
    [filteredModels],
  );

  const activeSingle: DevinSingleModel | null = useMemo(() => {
    if (!catalog || selectedId === FUSION_MODEL_ID) return null;
    return catalog.models.find((m) => m.id === selectedId) ?? null;
  }, [catalog, selectedId]);

  const activeFusionLead = useMemo(() => {
    const fusion = catalog?.fusion;
    if (!fusion) return null;
    return (
      fusion.leads.find((l) => l.id === selectedLeadId) ??
      fusion.leads.find((l) => l.id === fusion.defaultLeadId) ??
      fusion.leads[0] ??
      null
    );
  }, [catalog, selectedLeadId]);

  const activeFusionPairing = useMemo(() => {
    if (!catalog?.fusion || !activeFusionLead) return null;
    return findFusionPairing(catalog.fusion, activeFusionLead.id, selectedSidekickId);
  }, [catalog, activeFusionLead, selectedSidekickId]);

  // Use concise shortLabel for Sidekick chips unless two sidekicks for the active lead share a shortLabel
  const sidekickChipLabels = useMemo(() => {
    const map = new Map<string, string>();
    const fusion = catalog?.fusion;
    if (!fusion || !activeFusionLead) return map;
    const candidates = activeFusionLead.sidekickIds
      .map((id) => fusion.sidekicks.find((s) => s.id === id))
      .filter((s): s is NonNullable<typeof s> => s !== undefined);
    const counts = new Map<string, number>();
    for (const sk of candidates) {
      counts.set(sk.shortLabel, (counts.get(sk.shortLabel) ?? 0) + 1);
    }
    for (const sk of candidates) {
      map.set(sk.id, (counts.get(sk.shortLabel) ?? 0) > 1 ? sk.label : sk.shortLabel);
    }
    return map;
  }, [catalog?.fusion, activeFusionLead]);

  const accentTint = useMemo(
    () => withAlpha(theme.colors.accent, 0.14, theme.colors.surface2),
    [theme.colors.accent, theme.colors.surface2],
  );
  const accentBorderTint = useMemo(
    () => withAlpha(theme.colors.accent, 0.38, theme.colors.accent),
    [theme.colors.accent],
  );
  const successTint = useMemo(
    () => withAlpha(theme.colors.statusSuccess, 0.12, theme.colors.surface2),
    [theme.colors.statusSuccess, theme.colors.surface2],
  );
  const successBorderTint = useMemo(
    () => withAlpha(theme.colors.statusSuccess, 0.3, theme.colors.border),
    [theme.colors.statusSuccess, theme.colors.border],
  );

  const styles = useMemo(
    () => ({
      modalBody: {
        flex: 1,
        minHeight: 0,
      },
      modalContent: {
        flex: layout.compact ? undefined : 1,
        paddingHorizontal: 10,
        paddingVertical: 10,
        gap: 8,
      },
      body: {
        flex: 1,
        minHeight: 0,
        gap: 8,
      },
      searchRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      searchBox: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 7,
        paddingHorizontal: 10,
        height: 34,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      searchInput: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: 12.5,
        padding: 0,
      },
      clearButton: {
        padding: 2,
      },
      iconButton: {
        width: 34,
        height: 34,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      splitShell: {
        flex: layout.compact ? undefined : 1,
        minHeight: 0,
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        overflow: "hidden" as const,
      },
      listPane: {
        flex: layout.compact ? undefined : 0.95,
        minHeight: 0,
        maxHeight: layout.compact ? 210 : undefined,
        backgroundColor: theme.colors.surface0,
        borderRightWidth: layout.compact ? 0 : 1,
        borderBottomWidth: layout.compact ? 1 : 0,
        borderColor: theme.colors.border,
      },
      listPaneContent: {
        paddingVertical: 5,
      },
      detailPane: {
        flex: layout.compact ? undefined : 1.15,
        minHeight: 0,
        backgroundColor: theme.colors.surface1,
      },
      detailPaneContent: {
        padding: 10,
        gap: 10,
      },
      listDivider: {
        height: 1,
        backgroundColor: theme.colors.border,
        marginHorizontal: 10,
        marginVertical: 5,
      },
      sectionHeader: {
        fontSize: 10,
        fontWeight: "600" as const,
        letterSpacing: 0.6,
        textTransform: "uppercase" as const,
        color: theme.colors.foregroundMuted,
        paddingHorizontal: 10,
        paddingTop: 6,
        paddingBottom: 3,
      },
      listRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        marginHorizontal: 4,
        marginVertical: 1,
        paddingHorizontal: 7,
        paddingVertical: 6.5,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: "transparent",
        gap: 4,
      },
      listRowSelected: {
        backgroundColor: accentTint,
        borderColor: accentBorderTint,
      },
      listRowLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flex: 1,
        minWidth: 0,
      },
      featuredIconWrap: {
        width: 20,
        height: 20,
        borderRadius: 6,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.surface2,
        flexShrink: 0,
      },
      featuredIconWrapSelected: {
        backgroundColor: withAlpha(theme.colors.accent, 0.22, theme.colors.surface2),
      },
      rowLabelLine: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        flex: 1,
        minWidth: 0,
      },
      rowLabel: {
        fontSize: 12,
        lineHeight: 15.5,
        color: theme.colors.foreground,
        fontWeight: "500" as const,
        flexShrink: 1,
      },
      rowLabelSelected: {
        fontWeight: "600" as const,
      },
      liveDot: {
        width: 5,
        height: 5,
        borderRadius: 2.5,
        backgroundColor: theme.colors.statusSuccess,
        flexShrink: 0,
      },
      microTag: {
        paddingHorizontal: 4,
        paddingVertical: 0.5,
        borderRadius: 4,
        backgroundColor: accentTint,
        flexShrink: 0,
      },
      microTagText: {
        fontSize: 8.5,
        fontWeight: "700" as const,
        letterSpacing: 0.3,
        textTransform: "uppercase" as const,
        color: theme.colors.accent,
      },
      tierPill: {
        paddingHorizontal: 5,
        paddingVertical: 1.5,
        borderRadius: 5,
        borderWidth: 1,
        flexShrink: 0,
      },
      tierPillText: {
        fontSize: 9.5,
        fontWeight: "600" as const,
      },
      detailHeader: {
        gap: 6,
      },
      detailTitleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      detailIconBox: {
        width: 28,
        height: 28,
        borderRadius: 8,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        backgroundColor: accentTint,
        borderWidth: 1,
        borderColor: accentBorderTint,
        flexShrink: 0,
      },
      detailTitleTextCol: {
        flex: 1,
        minWidth: 0,
      },
      detailTitleLine: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      detailTitle: {
        fontSize: 15,
        lineHeight: 19,
        fontWeight: "700" as const,
        color: theme.colors.foreground,
        flexShrink: 1,
      },
      detailSubtitle: {
        fontSize: 11.5,
        lineHeight: 15.5,
        color: theme.colors.foregroundMuted,
      },
      metaRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 5,
      },
      metaBadge: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 2.5,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      metaBadgeText: {
        fontSize: 10.5,
        color: theme.colors.foregroundMuted,
        fontWeight: "500" as const,
      },
      detailDivider: {
        height: 1,
        backgroundColor: theme.colors.border,
      },
      fieldBlock: {
        gap: 5,
      },
      fieldHeaderRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
      },
      fieldLabel: {
        fontSize: 10,
        fontWeight: "700" as const,
        letterSpacing: 0.6,
        textTransform: "uppercase" as const,
        color: theme.colors.foregroundMuted,
      },
      fieldHint: {
        fontSize: 10.5,
        color: theme.colors.foregroundMuted,
      },
      chipWrap: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 5,
      },
      chip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      chipSelected: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      chipText: {
        fontSize: 11.5,
        fontWeight: "500" as const,
        color: theme.colors.foreground,
      },
      chipTextSelected: {
        color: theme.colors.accentForeground,
        fontWeight: "600" as const,
      },
      chipTierText: {
        fontSize: 9.5,
        fontWeight: "600" as const,
      },
      segmentedTrack: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        padding: 2.5,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 2,
      },
      segmentedItem: {
        flexGrow: 1,
        flexShrink: 0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingVertical: 5,
        paddingHorizontal: 4,
        borderRadius: 6.5,
      },
      segmentedItemActive: {
        backgroundColor: theme.colors.accent,
      },
      segmentedText: {
        fontSize: 10.5,
        fontWeight: "500" as const,
        color: theme.colors.foregroundMuted,
      },
      segmentedTextActive: {
        color: theme.colors.accentForeground,
        fontWeight: "600" as const,
      },
      infoStrip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 7,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      toggleCard: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      toggleCardActive: {
        borderColor: accentBorderTint,
        backgroundColor: accentTint,
      },
      toggleLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        flex: 1,
        minWidth: 0,
      },
      toggleIconWrap: {
        width: 24,
        height: 24,
        borderRadius: 6,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.surface2,
        flexShrink: 0,
      },
      toggleIconWrapActive: {
        backgroundColor: withAlpha(theme.colors.accent, 0.22, theme.colors.surface2),
      },
      toggleInfo: {
        flex: 1,
        minWidth: 0,
        gap: 1,
      },
      toggleTitle: {
        fontSize: 12.5,
        fontWeight: "600" as const,
        color: theme.colors.foreground,
      },
      toggleSubtitle: {
        fontSize: 10.5,
        lineHeight: 14,
        color: theme.colors.foregroundMuted,
      },
      toggleTrack: {
        width: 34,
        height: 20,
        borderRadius: 10,
        padding: 2,
        flexShrink: 0,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.surface2,
      },
      toggleTrackActive: {
        backgroundColor: theme.colors.accent,
      },
      toggleThumb: {
        width: 16,
        height: 16,
        borderRadius: 8,
        backgroundColor: theme.colors.foreground,
      },
      toggleThumbActive: {
        alignSelf: "flex-end" as const,
        backgroundColor: theme.colors.accentForeground,
      },
      pricingCard: {
        padding: 10,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 8,
      },
      pricingFreeCard: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: successBorderTint,
        backgroundColor: successTint,
      },
      pricingFreeLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      pricingFreeTitle: {
        fontSize: 12.5,
        fontWeight: "600" as const,
        color: theme.colors.statusSuccess,
      },
      pricingFreeHint: {
        fontSize: 10.5,
        color: theme.colors.foregroundMuted,
      },
      pricingGrid: {
        flexDirection: "row" as const,
        alignItems: "stretch" as const,
      },
      pricingCell: {
        flex: 1,
        paddingHorizontal: 6,
        gap: 1,
      },
      pricingCellBorder: {
        borderLeftWidth: 1,
        borderLeftColor: theme.colors.border,
      },
      pricingValue: {
        fontSize: 14,
        fontWeight: "700" as const,
        color: theme.colors.foreground,
      },
      pricingValueCompact: {
        fontSize: 12.5,
        fontWeight: "600" as const,
        color: theme.colors.foreground,
      },
      pricingLabel: {
        fontSize: 10.5,
        color: theme.colors.foregroundMuted,
      },
      pricingSubHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        paddingTop: 7,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      footerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        paddingTop: 8,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      footerSummary: {
        flex: 1,
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
      },
      footerSummaryText: {
        fontSize: 11.5,
        lineHeight: 14.5,
        color: theme.colors.foregroundMuted,
        flexShrink: 1,
      },
      footerButtons: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexShrink: 0,
      },
      cancelButton: {
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      applyButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 14,
        paddingVertical: 7,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      applyButtonDisabled: {
        opacity: 0.55,
      },
      applyText: {
        fontSize: 12.5,
        fontWeight: "600" as const,
        color: theme.colors.accentForeground,
      },
      cancelText: {
        fontSize: 12.5,
        fontWeight: "500" as const,
        color: theme.colors.foreground,
      },
      emptyText: {
        padding: 16,
        fontSize: 13,
        color: theme.colors.foregroundMuted,
      },
    }),
    [theme, layout.compact, accentTint, accentBorderTint, successTint, successBorderTint],
  );

  if (!isDevin) return null;

  const isFusionSelected = selectedId === FUSION_MODEL_ID && catalog?.fusion != null;

  const nonStandardSpeedOption = isFusionSelected
    ? activeFusionPairing?.supportsFast
      ? { id: "fast", label: "Fast Mode" }
      : null
    : activeSingle?.speeds.find((s) => s.id !== "standard") ?? null;

  const isFastOn =
    nonStandardSpeedOption !== null && selectedSpeed === nonStandardSpeedOption.id;

  const activeCostSummary = isFusionSelected
    ? isFastOn
      ? activeFusionPairing?.fastCostSummary ?? activeFusionPairing?.standardCostSummary
      : activeFusionPairing?.standardCostSummary
    : activeSingle
      ? isFastOn
        ? activeSingle.fastCostSummary ?? activeSingle.standardCostSummary
        : activeSingle.standardCostSummary
      : undefined;

  const activeCostTierRaw = isFusionSelected
    ? isFastOn
      ? activeFusionPairing?.fastCostTier ?? activeFusionPairing?.standardCostTier
      : activeFusionPairing?.standardCostTier
    : activeSingle
      ? isFastOn
        ? activeSingle.fastCostTier ?? activeSingle.costTier
        : activeSingle.costTier
      : undefined;

  const activeTierStyle = getCostTierStyle(activeCostTierRaw, theme);
  const costBreakdown = parseCostSummary(activeCostSummary);
  const isFreeSelection =
    activeTierStyle?.kind === "free" && (!costBreakdown || costBreakdown.primary.length === 0);

  const selectionSummary = (() => {
    if (isFusionSelected && activeFusionLead && catalog?.fusion) {
      const skLabel = sidekickChipLabels.get(selectedSidekickId);
      const eff = activeFusionLead.efforts.length > 0 ? effortTitle(selectedEffort) : null;
      const parts = [`${activeFusionLead.label}${skLabel ? ` + ${skLabel}` : ""}`];
      if (eff) parts.push(eff);
      if (isFastOn) parts.push("Fast");
      return parts.join(" · ");
    }
    if (activeSingle) {
      const eff = activeSingle.efforts.length > 0 ? effortTitle(selectedEffort) : null;
      const sp = isFastOn ? speedTitle(nonStandardSpeedOption?.id) : null;
      const parts = [activeSingle.label];
      if (eff) parts.push(eff);
      if (sp) parts.push(sp);
      return parts.join(" · ");
    }
    return "Select a model";
  })();

  const applyButtonLabel = applying ? "Applying..." : "Apply";

  const renderTierPill = (tier: CostTierStyle | null, useFullLabel = false) => {
    if (!tier) return null;
    return (
      <View
        style={[
          styles.tierPill,
          {
            backgroundColor: tier.bgColor,
            borderColor: tier.borderColor,
          },
        ]}
      >
        <Text style={[styles.tierPillText, { color: tier.textColor }]}>
          {useFullLabel ? tier.fullLabel : tier.shortLabel}
        </Text>
      </View>
    );
  };

  const renderModelRow = (model: DevinSingleModel) => {
    const selected = selectedId === model.id;
    const isLive = liveModelId === model.id;
    const isAdaptive = model.id === ADAPTIVE_MODEL_ID;
    const tierStyle = getCostTierStyle(model.costTier, theme);

    return (
      <Pressable
        key={model.id}
        accessibilityRole="button"
        accessibilityLabel={model.label}
        onPress={() => handleSelectFamily(model.id)}
        style={({ pressed }) => [
          styles.listRow,
          selected && styles.listRowSelected,
          pressed && !selected && { backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.listRowLeft}>
          {isAdaptive ? (
            <View
              style={[
                styles.featuredIconWrap,
                selected && styles.featuredIconWrapSelected,
              ]}
            >
              <Icon
                name="Sparkles"
                size={12}
                color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
              />
            </View>
          ) : null}
          <View style={styles.rowLabelLine}>
            <Text
              style={[styles.rowLabel, selected && styles.rowLabelSelected]}
            >
              {model.label}
            </Text>
            {isLive ? <View style={styles.liveDot} /> : null}
            {model.isNew ? (
              <View style={styles.microTag}>
                <Text style={styles.microTagText}>New</Text>
              </View>
            ) : model.isBeta ? (
              <View style={styles.microTag}>
                <Text style={styles.microTagText}>Beta</Text>
              </View>
            ) : null}
          </View>
        </View>
        {isAdaptive ? (
          <View
            style={[
              styles.tierPill,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text style={[styles.tierPillText, { color: theme.colors.foregroundMuted }]}>
              Auto
            </Text>
          </View>
        ) : (
          renderTierPill(tierStyle, false)
        )}
      </Pressable>
    );
  };

  const renderPricingCard = () => {
    if (isFreeSelection) {
      return (
        <View style={styles.pricingFreeCard}>
          <View style={styles.pricingFreeLeft}>
            <Icon name="Check" size={13} color={theme.colors.statusSuccess} />
            <Text style={styles.pricingFreeTitle}>Free</Text>
          </View>
          <Text style={styles.pricingFreeHint}>$0 / 1M · Standard speed</Text>
        </View>
      );
    }

    if (!costBreakdown || costBreakdown.primary.length === 0) return null;

    return (
      <View style={styles.pricingCard}>
        <View style={styles.fieldHeaderRow}>
          <Text style={styles.fieldLabel}>
            {isFusionSelected ? "Lead Pricing" : "Pricing"}
          </Text>
          <Text style={styles.fieldHint}>per 1M tokens</Text>
        </View>
        <View style={styles.pricingGrid}>
          {costBreakdown.primary.map((cell, index) => (
            <View
              key={cell.label}
              style={[styles.pricingCell, index > 0 && styles.pricingCellBorder]}
            >
              <Text style={styles.pricingValue}>{cell.rate}</Text>
              <Text style={styles.pricingLabel}>{cell.shortLabel}</Text>
            </View>
          ))}
        </View>

        {isFusionSelected && (costBreakdown.sidekickIsFree || costBreakdown.sidekick.length > 0) ? (
          <>
            <View style={styles.pricingSubHeader}>
              <Text style={styles.fieldLabel}>Sidekick Pricing</Text>
              {costBreakdown.sidekickIsFree ? (
                renderTierPill(getCostTierStyle("Free", theme), true)
              ) : (
                <Text style={styles.fieldHint}>per 1M tokens</Text>
              )}
            </View>
            {!costBreakdown.sidekickIsFree && costBreakdown.sidekick.length > 0 ? (
              <View style={styles.pricingGrid}>
                {costBreakdown.sidekick.map((cell, index) => (
                  <View
                    key={cell.label}
                    style={[styles.pricingCell, index > 0 && styles.pricingCellBorder]}
                  >
                    <Text style={styles.pricingValueCompact}>{cell.rate}</Text>
                    <Text style={styles.pricingLabel}>{cell.shortLabel}</Text>
                  </View>
                ))}
              </View>
            ) : null}
          </>
        ) : null}
      </View>
    );
  };

  return (
    <>
      <Action
        title={trigger.title}
        icon={trigger.icon}
        onPress={() => setOpen(true)}
      />
      <Modal
        title="Devin Model"
        icon={<Icon name="Layers" size={16} color={theme.colors.foreground} />}
        open={open}
        onOpenChange={setOpen}
      >
        <Modal.Content
          scrollable={layout.compact}
          style={layout.compact ? undefined : styles.modalBody}
          contentContainerStyle={styles.modalContent}
        >
          <View style={styles.body}>
            <View style={styles.searchRow}>
              <View style={styles.searchBox}>
                <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
                <TextInput
                  style={styles.searchInput}
                  value={search}
                  onChangeText={setSearch}
                  placeholder="Search models, Fusion, or cost..."
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                {search.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Clear search"
                    onPress={() => setSearch("")}
                    style={styles.clearButton}
                  >
                    <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Refresh Devin models"
                onPress={handleRefresh}
                style={({ pressed }) => [styles.iconButton, pressed && { opacity: 0.75 }]}
              >
                <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
              </Pressable>
            </View>

            {catalogQuery.isLoading && !catalog ? (
              <Text style={styles.emptyText}>Loading Devin models...</Text>
            ) : catalogQuery.isError && !catalog ? (
              <Text style={styles.emptyText}>
                Failed to load Devin models. Confirm `devin auth status` on the daemon host.
              </Text>
            ) : (
              <View style={styles.splitShell}>
                <ScrollView
                  style={styles.listPane}
                  contentContainerStyle={styles.listPaneContent}
                  showsVerticalScrollIndicator
                >
                  {showAdaptive
                    ? renderModelRow(
                        catalog!.models.find((m) => m.id === ADAPTIVE_MODEL_ID)!,
                      )
                    : null}

                  {showFusion ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Fusion"
                      onPress={() => handleSelectFamily(FUSION_MODEL_ID)}
                      style={({ pressed }) => [
                        styles.listRow,
                        selectedId === FUSION_MODEL_ID && styles.listRowSelected,
                        pressed &&
                          selectedId !== FUSION_MODEL_ID && {
                            backgroundColor: theme.colors.surface1,
                          },
                      ]}
                    >
                      <View style={styles.listRowLeft}>
                        <View
                          style={[
                            styles.featuredIconWrap,
                            selectedId === FUSION_MODEL_ID && styles.featuredIconWrapSelected,
                          ]}
                        >
                          <Icon
                            name="Layers"
                            size={12}
                            color={
                              selectedId === FUSION_MODEL_ID
                                ? theme.colors.accent
                                : theme.colors.foregroundMuted
                            }
                          />
                        </View>
                        <View style={styles.rowLabelLine}>
                          <Text
                            style={[
                              styles.rowLabel,
                              selectedId === FUSION_MODEL_ID && styles.rowLabelSelected,
                            ]}
                          >
                            Fusion
                          </Text>
                          {liveModelId === FUSION_MODEL_ID ? (
                            <View style={styles.liveDot} />
                          ) : null}
                        </View>
                      </View>
                      <View
                        style={[
                          styles.tierPill,
                          {
                            backgroundColor: theme.colors.surface2,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={[styles.tierPillText, { color: theme.colors.foregroundMuted }]}
                        >
                          {catalog?.fusion?.leads.length ?? 0} leads
                        </Text>
                      </View>
                    </Pressable>
                  ) : null}

                  {(showAdaptive || showFusion) &&
                  (recommendedModels.length > 0 || otherModels.length > 0) ? (
                    <View style={styles.listDivider} />
                  ) : null}

                  {recommendedModels.length > 0 ? (
                    <>
                      <Text style={styles.sectionHeader}>Recommended</Text>
                      {recommendedModels.map(renderModelRow)}
                    </>
                  ) : null}

                  {otherModels.length > 0 ? (
                    <>
                      <Text style={styles.sectionHeader}>All Models</Text>
                      {otherModels.map(renderModelRow)}
                    </>
                  ) : null}

                  {!showAdaptive &&
                  !showFusion &&
                  recommendedModels.length === 0 &&
                  otherModels.length === 0 ? (
                    <Text style={styles.emptyText}>No matching models.</Text>
                  ) : null}
                </ScrollView>

                <ScrollView
                  style={styles.detailPane}
                  contentContainerStyle={styles.detailPaneContent}
                  showsVerticalScrollIndicator
                >
                  {isFusionSelected && catalog?.fusion && activeFusionLead ? (
                    <>
                      <View style={styles.detailHeader}>
                        <View style={styles.detailTitleRow}>
                          <View style={styles.detailIconBox}>
                            <Icon name="Layers" size={14} color={theme.colors.accent} />
                          </View>
                          <View style={styles.detailTitleTextCol}>
                            <View style={styles.detailTitleLine}>
                              <Text style={styles.detailTitle}>Fusion</Text>
                              {renderTierPill(activeTierStyle, true)}
                            </View>
                            <Text style={styles.detailSubtitle}>
                              {catalog.fusion.description}
                            </Text>
                          </View>
                        </View>

                        <View style={styles.metaRow}>
                          {formatContextLabel(activeFusionLead.maxContextTokens) ? (
                            <View style={styles.metaBadge}>
                              <Icon name="Cpu" size={10} color={theme.colors.foregroundMuted} />
                              <Text style={styles.metaBadgeText}>
                                {formatContextLabel(activeFusionLead.maxContextTokens)}
                              </Text>
                            </View>
                          ) : null}
                          {activeFusionLead.fixedEffortLabel ? (
                            <View style={styles.metaBadge}>
                              <Text style={styles.metaBadgeText}>
                                Effort fixed: {activeFusionLead.fixedEffortLabel}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                      </View>

                      <View style={styles.detailDivider} />

                      <View style={styles.fieldBlock}>
                        <View style={styles.fieldHeaderRow}>
                          <Text style={styles.fieldLabel}>Lead Model</Text>
                          <Text style={styles.fieldHint}>Planning</Text>
                        </View>
                        <View style={styles.chipWrap}>
                          {catalog.fusion.leads.map((lead) => {
                            const active = lead.id === activeFusionLead.id;
                            return (
                              <Pressable
                                key={lead.id}
                                accessibilityRole="button"
                                accessibilityLabel={lead.label}
                                onPress={() => handleSelectLead(lead.id)}
                                style={({ pressed }) => [
                                  styles.chip,
                                  active && styles.chipSelected,
                                  pressed && { opacity: 0.85 },
                                ]}
                              >
                                <Text
                                  style={[styles.chipText, active && styles.chipTextSelected]}
                                >
                                  {lead.label}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>

                      {activeFusionLead.efforts.length > 0 ? (
                        <View style={styles.fieldBlock}>
                          <Text style={styles.fieldLabel}>Reasoning Effort</Text>
                          <View style={styles.segmentedTrack}>
                            {activeFusionLead.efforts.map((effort) => {
                              const active = selectedEffort === effort.id;
                              return (
                                <Pressable
                                  key={effort.id}
                                  accessibilityRole="button"
                                  accessibilityLabel={effort.label}
                                  onPress={() => setSelectedEffort(effort.id)}
                                  style={({ pressed }) => [
                                    styles.segmentedItem,
                                    active && styles.segmentedItemActive,
                                    pressed && !active && { opacity: 0.8 },
                                  ]}
                                >
                                  <Text
                                    style={[
                                      styles.segmentedText,
                                      active && styles.segmentedTextActive,
                                    ]}
                                  >
                                    {effort.label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        </View>
                      ) : null}

                      <View style={styles.fieldBlock}>
                        <View style={styles.fieldHeaderRow}>
                          <Text style={styles.fieldLabel}>Sidekick</Text>
                          <Text style={styles.fieldHint}>Execution</Text>
                        </View>
                        <View style={styles.chipWrap}>
                          {activeFusionLead.sidekickIds.map((skId) => {
                            const sk = catalog.fusion!.sidekicks.find((s) => s.id === skId);
                            if (!sk) return null;
                            const active = selectedSidekickId === sk.id;
                            const skTier = getCostTierStyle(sk.costTier, theme);
                            const chipLabel = sidekickChipLabels.get(sk.id) ?? sk.shortLabel;
                            return (
                              <Pressable
                                key={sk.id}
                                accessibilityRole="button"
                                accessibilityLabel={sk.label}
                                onPress={() => handleSelectSidekick(sk.id)}
                                style={({ pressed }) => [
                                  styles.chip,
                                  active && styles.chipSelected,
                                  pressed && { opacity: 0.85 },
                                ]}
                              >
                                <Text
                                  style={[styles.chipText, active && styles.chipTextSelected]}
                                >
                                  {chipLabel}
                                </Text>
                                {skTier ? (
                                  <Text
                                    style={[
                                      styles.chipTierText,
                                      {
                                        color: active
                                          ? theme.colors.accentForeground
                                          : skTier.textColor,
                                        opacity: active ? 0.85 : 1,
                                      },
                                    ]}
                                  >
                                    {skTier.shortLabel}
                                  </Text>
                                ) : null}
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>

                      <Pressable
                        accessibilityRole="switch"
                        accessibilityLabel="Fast Mode"
                        disabled={!nonStandardSpeedOption}
                        onPress={() => {
                          if (!nonStandardSpeedOption) return;
                          setSelectedSpeed(isFastOn ? "standard" : nonStandardSpeedOption.id);
                        }}
                        style={[
                          styles.toggleCard,
                          isFastOn && styles.toggleCardActive,
                          !nonStandardSpeedOption && { opacity: 0.5 },
                        ]}
                      >
                        <View style={styles.toggleLeft}>
                          <View
                            style={[
                              styles.toggleIconWrap,
                              isFastOn && styles.toggleIconWrapActive,
                            ]}
                          >
                            <Icon
                              name="Zap"
                              size={12}
                              color={isFastOn ? theme.colors.accent : theme.colors.foregroundMuted}
                            />
                          </View>
                          <View style={styles.toggleInfo}>
                            <Text style={styles.toggleTitle}>Fast Mode</Text>
                            <Text style={styles.toggleSubtitle}>
                              {nonStandardSpeedOption
                                ? buildSpeedPriceComparison({
                                    standardCostSummary: activeFusionPairing?.standardCostSummary,
                                    fastCostSummary: activeFusionPairing?.fastCostSummary,
                                    speedId: "fast",
                                  })
                                : "Unavailable for this pairing"}
                            </Text>
                          </View>
                        </View>
                        <View
                          style={[
                            styles.toggleTrack,
                            isFastOn && styles.toggleTrackActive,
                          ]}
                        >
                          <View
                            style={[styles.toggleThumb, isFastOn && styles.toggleThumbActive]}
                          />
                        </View>
                      </Pressable>

                      {renderPricingCard()}
                    </>
                  ) : activeSingle ? (
                    <>
                      <View style={styles.detailHeader}>
                        <View style={styles.detailTitleRow}>
                          <View style={styles.detailIconBox}>
                            <Icon
                              name={activeSingle.id === ADAPTIVE_MODEL_ID ? "Sparkles" : "Cpu"}
                              size={14}
                              color={theme.colors.accent}
                            />
                          </View>
                          <View style={styles.detailTitleTextCol}>
                            <View style={styles.detailTitleLine}>
                              <Text style={styles.detailTitle}>
                                {activeSingle.label}
                              </Text>
                              {renderTierPill(activeTierStyle, true)}
                            </View>
                            {activeSingle.description ? (
                              <Text style={styles.detailSubtitle}>
                                {activeSingle.description}
                              </Text>
                            ) : null}
                          </View>
                        </View>

                        <View style={styles.metaRow}>
                          {formatContextLabel(activeSingle.maxContextTokens) ? (
                            <View style={styles.metaBadge}>
                              <Icon name="Cpu" size={10} color={theme.colors.foregroundMuted} />
                              <Text style={styles.metaBadgeText}>
                                {formatContextLabel(activeSingle.maxContextTokens)}
                              </Text>
                            </View>
                          ) : null}
                          {activeSingle.isNew ? (
                            <View style={styles.metaBadge}>
                              <Text style={[styles.metaBadgeText, { color: theme.colors.accent }]}>
                                New
                              </Text>
                            </View>
                          ) : null}
                          {activeSingle.isBeta ? (
                            <View style={styles.metaBadge}>
                              <Text style={[styles.metaBadgeText, { color: theme.colors.accent }]}>
                                Beta
                              </Text>
                            </View>
                          ) : null}
                        </View>
                      </View>

                      <View style={styles.detailDivider} />

                      {activeSingle.efforts.length > 0 ? (
                        <View style={styles.fieldBlock}>
                          <Text style={styles.fieldLabel}>Reasoning Effort</Text>
                          <View style={styles.segmentedTrack}>
                            {activeSingle.efforts.map((effort) => {
                              const active = selectedEffort === effort.id;
                              return (
                                <Pressable
                                  key={effort.id}
                                  accessibilityRole="button"
                                  accessibilityLabel={effort.label}
                                  onPress={() => setSelectedEffort(effort.id)}
                                  style={({ pressed }) => [
                                    styles.segmentedItem,
                                    active && styles.segmentedItemActive,
                                    pressed && !active && { opacity: 0.8 },
                                  ]}
                                >
                                  <Text
                                    style={[
                                      styles.segmentedText,
                                      active && styles.segmentedTextActive,
                                    ]}
                                  >
                                    {effort.label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        </View>
                      ) : (
                        <View style={styles.infoStrip}>
                          <Icon name="Sparkles" size={12} color={theme.colors.foregroundMuted} />
                          <Text style={styles.detailSubtitle}>
                            Automatic or fixed reasoning effort
                          </Text>
                        </View>
                      )}

                      {nonStandardSpeedOption ? (
                        <Pressable
                          accessibilityRole="switch"
                          accessibilityLabel={nonStandardSpeedOption.label}
                          onPress={() =>
                            setSelectedSpeed(isFastOn ? "standard" : nonStandardSpeedOption.id)
                          }
                          style={[styles.toggleCard, isFastOn && styles.toggleCardActive]}
                        >
                          <View style={styles.toggleLeft}>
                            <View
                              style={[
                                styles.toggleIconWrap,
                                isFastOn && styles.toggleIconWrapActive,
                              ]}
                            >
                              <Icon
                                name="Zap"
                                size={12}
                                color={isFastOn ? theme.colors.accent : theme.colors.foregroundMuted}
                              />
                            </View>
                            <View style={styles.toggleInfo}>
                              <Text style={styles.toggleTitle}>
                                {nonStandardSpeedOption.id === "ultrafast"
                                  ? "Ultrafast Mode"
                                  : "Fast Mode"}
                              </Text>
                              <Text style={styles.toggleSubtitle}>
                                {buildSpeedPriceComparison({
                                  standardCostSummary: activeSingle.standardCostSummary,
                                  fastCostSummary: activeSingle.fastCostSummary,
                                  standardIsFree:
                                    activeSingle.costTier?.toLowerCase() === "free",
                                  speedId: nonStandardSpeedOption.id,
                                })}
                              </Text>
                            </View>
                          </View>
                          <View
                            style={[styles.toggleTrack, isFastOn && styles.toggleTrackActive]}
                          >
                            <View
                              style={[styles.toggleThumb, isFastOn && styles.toggleThumbActive]}
                            />
                          </View>
                        </Pressable>
                      ) : null}

                      {renderPricingCard()}
                    </>
                  ) : (
                    <Text style={styles.emptyText}>Select a model family on the left.</Text>
                  )}
                </ScrollView>
              </View>
            )}

            <View style={styles.footerRow}>
              {!layout.compact ? (
                <View style={styles.footerSummary}>
                  <Text style={styles.footerSummaryText} numberOfLines={2}>
                    {selectionSummary}
                  </Text>
                  {renderTierPill(activeTierStyle, false)}
                </View>
              ) : (
                <View style={styles.footerSummary} />
              )}
              <View style={styles.footerButtons}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel"
                  onPress={() => setOpen(false)}
                  style={({ pressed }) => [styles.cancelButton, pressed && { opacity: 0.8 }]}
                >
                  <Text style={styles.cancelText}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={selectionSummary}
                  disabled={applying || !catalog}
                  onPress={handleApply}
                  style={({ pressed }) => [
                    styles.applyButton,
                    (applying || !catalog) && styles.applyButtonDisabled,
                    pressed && !applying && catalog && { opacity: 0.88 },
                  ]}
                >
                  <Icon name="Check" size={13} color={theme.colors.accentForeground} />
                  <Text style={styles.applyText}>{applyButtonLabel}</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}
