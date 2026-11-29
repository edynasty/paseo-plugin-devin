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
  readonly value: string;
}

interface ParsedCostBreakdown {
  readonly primary: readonly CostCell[];
  readonly sidekick: readonly CostCell[];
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

function parseCostParts(segment: string, prefix: string): CostCell[] {
  const trimmed = segment.trim();
  if (!trimmed) return [];
  if (/^free$/i.test(trimmed)) {
    return [{ label: prefix ? `${prefix} cost` : "Cost", value: "Free" }];
  }
  const cells: CostCell[] = [];
  for (const part of trimmed.split("·")) {
    const item = part.trim();
    const match = /^(\$[\d.]+\s*\/\s*1M)\s+(.+)$/i.exec(item);
    if (match) {
      const value = match[1].replace(/\s+/g, " ");
      const rawLabel = match[2].trim();
      const label = prefix ? `${prefix} ${rawLabel.toLowerCase()}` : rawLabel;
      cells.push({ label, value });
    } else if (item) {
      cells.push({ label: prefix || "Cost", value: item });
    }
  }
  return cells;
}

function parseCostSummary(summary?: string): ParsedCostBreakdown | null {
  if (!summary) return null;
  const sidekickColon = /·\s*Sidekick:\s*/i.exec(summary);
  if (sidekickColon) {
    const leadSegment = summary.slice(0, sidekickColon.index);
    const sidekickSegment = summary.slice(sidekickColon.index + sidekickColon[0].length);
    return {
      primary: parseCostParts(leadSegment, ""),
      sidekick: parseCostParts(sidekickSegment, "Sidekick"),
    };
  }
  const all = parseCostParts(summary, "");
  if (all.length === 0) return null;
  const primary = all.filter((cell) => !/^sidekick\b/i.test(cell.label));
  const sidekick = all.filter((cell) => /^sidekick\b/i.test(cell.label));
  return { primary, sidekick };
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

  const styles = useMemo(
    () => ({
      modalContent: {
        padding: 12,
        gap: 8,
      },
      body: {
        flex: 1,
        gap: 8,
      },
      searchRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      searchBox: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      searchInput: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: 13,
        padding: 0,
      },
      iconButton: {
        padding: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      split: {
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        gap: 8,
        minHeight: layout.compact ? undefined : 510,
      },
      listPane: {
        flex: layout.compact ? undefined : 0.78,
        maxHeight: layout.compact ? 220 : 525,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      detailPane: {
        flex: layout.compact ? undefined : 1.32,
        maxHeight: layout.compact ? undefined : 525,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: 10,
      },
      sectionHeader: {
        fontSize: 11,
        fontWeight: "600" as const,
        color: theme.colors.foregroundMuted,
        paddingHorizontal: 10,
        paddingTop: 7,
        paddingBottom: 3,
      },
      listRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        paddingHorizontal: 10,
        paddingVertical: 6,
        gap: 6,
      },
      listRowSelected: {
        backgroundColor: theme.colors.surface2,
      },
      listRowLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 7,
        flex: 1,
      },
      rowLabel: {
        fontSize: 13,
        color: theme.colors.foreground,
        fontWeight: "500" as const,
      },
      rowBadgeFree: {
        fontSize: 11,
        fontWeight: "600" as const,
        color: theme.colors.statusSuccess,
      },
      rowBadgeMuted: {
        fontSize: 11,
        color: theme.colors.foregroundMuted,
      },
      detailTitle: {
        fontSize: 15,
        fontWeight: "700" as const,
        color: theme.colors.foreground,
      },
      detailSubtitle: {
        fontSize: 11,
        color: theme.colors.foregroundMuted,
        marginTop: 1,
      },
      metaRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 5,
        marginTop: 4,
      },
      metaBadge: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      metaBadgeText: {
        fontSize: 10,
        color: theme.colors.foregroundMuted,
        fontWeight: "500" as const,
      },
      fieldBlock: {
        marginTop: 6,
        gap: 4,
      },
      fieldLabel: {
        fontSize: 11,
        fontWeight: "600" as const,
        color: theme.colors.foregroundMuted,
      },
      chipWrap: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 4,
      },
      chip: {
        paddingHorizontal: 7,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      chipSelected: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      chipText: {
        fontSize: 11,
        fontWeight: "500" as const,
        color: theme.colors.foreground,
      },
      chipTextSelected: {
        color: theme.colors.accentForeground,
        fontWeight: "600" as const,
      },
      toggleRow: {
        marginTop: 6,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        paddingVertical: 5,
        paddingHorizontal: 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      toggleInfo: {
        flex: 1,
        flexShrink: 1,
      },
      toggleTrack: {
        width: 36,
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
      costSection: {
        marginTop: 6,
        padding: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 4,
      },
      costGrid: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 5,
      },
      costCell: {
        minWidth: 68,
        flex: 1,
        gap: 1,
      },
      costLabel: {
        fontSize: 10,
        color: theme.colors.foregroundMuted,
      },
      costValue: {
        fontSize: 11,
        fontWeight: "600" as const,
        color: theme.colors.foreground,
      },
      footerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 8,
        marginTop: 2,
      },
      cancelButton: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      applyButton: {
        paddingHorizontal: 16,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      applyButtonDisabled: {
        opacity: 0.55,
      },
      applyText: {
        fontSize: 13,
        fontWeight: "600" as const,
        color: theme.colors.accentForeground,
      },
      cancelText: {
        fontSize: 13,
        fontWeight: "500" as const,
        color: theme.colors.foreground,
      },
      emptyText: {
        padding: 16,
        fontSize: 13,
        color: theme.colors.foregroundMuted,
      },
    }),
    [theme, layout.compact],
  );

  if (!isDevin) return null;

  const isFusionSelected = selectedId === FUSION_MODEL_ID && catalog?.fusion != null;

  // Determine current cost breakdown for the detail pane
  const activeCostSummary = isFusionSelected
    ? selectedSpeed === "fast" && activeFusionPairing?.supportsFast
      ? activeFusionPairing.fastCostSummary ?? activeFusionPairing.standardCostSummary
      : activeFusionPairing?.standardCostSummary
    : activeSingle
      ? selectedSpeed !== "standard"
        ? activeSingle.fastCostSummary ?? activeSingle.standardCostSummary
        : activeSingle.standardCostSummary
      : undefined;
  const costBreakdown = parseCostSummary(activeCostSummary);

  const nonStandardSpeedOption = isFusionSelected
    ? activeFusionPairing?.supportsFast
      ? { id: "fast", label: "Fast Mode" }
      : null
    : activeSingle?.speeds.find((s) => s.id !== "standard") ?? null;

  const isFastOn =
    nonStandardSpeedOption !== null && selectedSpeed === nonStandardSpeedOption.id;

  const applySummary = (() => {
    if (applying) return "Applying...";
    if (isFusionSelected && activeFusionLead && catalog?.fusion) {
      const sk = catalog.fusion.sidekicks.find((s) => s.id === selectedSidekickId);
      const eff = activeFusionLead.efforts.length > 0 ? effortTitle(selectedEffort) : null;
      const parts = [`${activeFusionLead.label}${sk ? ` + ${sk.shortLabel}` : ""}`];
      if (eff) parts.push(eff);
      if (isFastOn) parts.push("Fast");
      return `Apply Fusion (${parts.join(" · ")})`;
    }
    if (activeSingle) {
      const eff = activeSingle.efforts.length > 0 ? effortTitle(selectedEffort) : null;
      const sp = isFastOn ? speedTitle(nonStandardSpeedOption?.id) : null;
      const parts = [activeSingle.label];
      if (eff) parts.push(eff);
      if (sp) parts.push(sp);
      return `Apply ${parts.join(" · ")}`;
    }
    return "Apply";
  })();

  const renderModelRow = (model: DevinSingleModel) => {
    const selected = selectedId === model.id;
    const isFree = model.costTier?.toLowerCase() === "free";
    return (
      <Pressable
        key={model.id}
        accessibilityRole="button"
        accessibilityLabel={model.label}
        onPress={() => handleSelectFamily(model.id)}
        style={[styles.listRow, selected && styles.listRowSelected]}
      >
        <View style={styles.listRowLeft}>
          <Icon
            name={model.id === ADAPTIVE_MODEL_ID ? "Sparkles" : "Cpu"}
            size={14}
            color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <Text style={styles.rowLabel} numberOfLines={1}>
            {model.label}
          </Text>
        </View>
        {isFree ? <Text style={styles.rowBadgeFree}>Free</Text> : null}
      </Pressable>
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
        <Modal.Content contentContainerStyle={styles.modalContent}>
          <View style={styles.body}>
            <View style={styles.searchRow}>
              <View style={styles.searchBox}>
                <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
                <TextInput
                  style={styles.searchInput}
                  value={search}
                  onChangeText={setSearch}
                  placeholder="Search all models..."
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Refresh Devin models"
                onPress={handleRefresh}
                style={styles.iconButton}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
              </Pressable>
            </View>

            {catalogQuery.isLoading && !catalog ? (
              <Text style={styles.emptyText}>Loading Devin models...</Text>
            ) : catalogQuery.isError && !catalog ? (
              <Text style={styles.emptyText}>
                Failed to load Devin models. Confirm `devin auth status` on the daemon host.
              </Text>
            ) : (
              <View style={styles.split}>
                <ScrollView style={styles.listPane}>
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
                      style={[
                        styles.listRow,
                        selectedId === FUSION_MODEL_ID && styles.listRowSelected,
                      ]}
                    >
                      <View style={styles.listRowLeft}>
                        <Icon
                          name="Layers"
                          size={14}
                          color={
                            selectedId === FUSION_MODEL_ID
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted
                          }
                        />
                        <Text style={styles.rowLabel}>Fusion</Text>
                      </View>
                      <Text style={styles.rowBadgeMuted}>
                        {catalog?.fusion?.leads.length ?? 0} leads
                      </Text>
                    </Pressable>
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

                <ScrollView style={styles.detailPane}>
                  {isFusionSelected && catalog?.fusion && activeFusionLead ? (
                    <View>
                      <Text style={styles.detailTitle}>Fusion</Text>
                      <Text style={styles.detailSubtitle}>{catalog.fusion.description}</Text>
                      <View style={styles.metaRow}>
                        {formatContextLabel(activeFusionLead.maxContextTokens) ? (
                          <View style={styles.metaBadge}>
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

                      <View style={styles.fieldBlock}>
                        <Text style={styles.fieldLabel}>Lead</Text>
                        <View style={styles.chipWrap}>
                          {catalog.fusion.leads.map((lead) => {
                            const active = lead.id === activeFusionLead.id;
                            return (
                              <Pressable
                                key={lead.id}
                                accessibilityRole="button"
                                accessibilityLabel={lead.label}
                                onPress={() => handleSelectLead(lead.id)}
                                style={[styles.chip, active && styles.chipSelected]}
                              >
                                <Text style={[styles.chipText, active && styles.chipTextSelected]}>
                                  {lead.label}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>

                      {activeFusionLead.efforts.length > 0 ? (
                        <View style={styles.fieldBlock}>
                          <Text style={styles.fieldLabel}>Effort</Text>
                          <View style={styles.chipWrap}>
                            {activeFusionLead.efforts.map((effort) => {
                              const active = selectedEffort === effort.id;
                              return (
                                <Pressable
                                  key={effort.id}
                                  accessibilityRole="button"
                                  accessibilityLabel={effort.label}
                                  onPress={() => setSelectedEffort(effort.id)}
                                  style={[styles.chip, active && styles.chipSelected]}
                                >
                                  <Text
                                    style={[styles.chipText, active && styles.chipTextSelected]}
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
                        <Text style={styles.fieldLabel}>Sidekick</Text>
                        <View style={styles.chipWrap}>
                          {activeFusionLead.sidekickIds.map((skId) => {
                            const sk = catalog.fusion!.sidekicks.find((s) => s.id === skId);
                            if (!sk) return null;
                            const active = selectedSidekickId === sk.id;
                            return (
                              <Pressable
                                key={sk.id}
                                accessibilityRole="button"
                                accessibilityLabel={sk.label}
                                onPress={() => handleSelectSidekick(sk.id)}
                                style={[styles.chip, active && styles.chipSelected]}
                              >
                                <Text style={[styles.chipText, active && styles.chipTextSelected]}>
                                  {sk.label}
                                </Text>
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
                        style={styles.toggleRow}
                      >
                        <View style={styles.toggleInfo}>
                          <Text style={styles.rowLabel}>Fast Mode</Text>
                          <Text style={styles.detailSubtitle}>
                            {nonStandardSpeedOption
                              ? "Higher speed at higher token cost"
                              : "Unavailable for this Lead + Sidekick pairing"}
                          </Text>
                        </View>
                        <View
                          style={[
                            styles.toggleTrack,
                            isFastOn && styles.toggleTrackActive,
                            !nonStandardSpeedOption && { opacity: 0.4 },
                          ]}
                        >
                          <View
                            style={[styles.toggleThumb, isFastOn && styles.toggleThumbActive]}
                          />
                        </View>
                      </Pressable>

                      {costBreakdown ? (
                        <View style={styles.costSection}>
                          <Text style={styles.fieldLabel}>Cost</Text>
                          <View style={styles.costGrid}>
                            {costBreakdown.primary.map((cell) => (
                              <View key={cell.label} style={styles.costCell}>
                                <Text style={styles.costLabel}>{cell.label}</Text>
                                <Text style={styles.costValue}>{cell.value}</Text>
                              </View>
                            ))}
                          </View>
                          {costBreakdown.sidekick.length > 0 ? (
                            <View style={styles.costGrid}>
                              {costBreakdown.sidekick.map((cell) => (
                                <View key={cell.label} style={styles.costCell}>
                                  <Text style={styles.costLabel}>{cell.label}</Text>
                                  <Text style={styles.costValue}>{cell.value}</Text>
                                </View>
                              ))}
                            </View>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  ) : activeSingle ? (
                    <View>
                      <Text style={styles.detailTitle}>{activeSingle.label}</Text>
                      {activeSingle.description ? (
                        <Text style={styles.detailSubtitle}>{activeSingle.description}</Text>
                      ) : null}
                      <View style={styles.metaRow}>
                        {formatContextLabel(activeSingle.maxContextTokens) ? (
                          <View style={styles.metaBadge}>
                            <Text style={styles.metaBadgeText}>
                              {formatContextLabel(activeSingle.maxContextTokens)}
                            </Text>
                          </View>
                        ) : null}
                        {activeSingle.costTier ? (
                          <View style={styles.metaBadge}>
                            <Text
                              style={[
                                styles.metaBadgeText,
                                activeSingle.costTier.toLowerCase() === "free" && {
                                  color: theme.colors.statusSuccess,
                                },
                              ]}
                            >
                              {activeSingle.costTier}
                            </Text>
                          </View>
                        ) : null}
                      </View>

                      {activeSingle.efforts.length > 0 ? (
                        <View style={styles.fieldBlock}>
                          <Text style={styles.fieldLabel}>Effort</Text>
                          <View style={styles.chipWrap}>
                            {activeSingle.efforts.map((effort) => {
                              const active = selectedEffort === effort.id;
                              return (
                                <Pressable
                                  key={effort.id}
                                  accessibilityRole="button"
                                  accessibilityLabel={effort.label}
                                  onPress={() => setSelectedEffort(effort.id)}
                                  style={[styles.chip, active && styles.chipSelected]}
                                >
                                  <Text
                                    style={[styles.chipText, active && styles.chipTextSelected]}
                                  >
                                    {effort.label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        </View>
                      ) : (
                        <View style={styles.fieldBlock}>
                          <Text style={styles.detailSubtitle}>
                            This model uses automatic or fixed reasoning effort.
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
                          style={styles.toggleRow}
                        >
                          <View style={styles.toggleInfo}>
                            <Text style={styles.rowLabel}>
                              {nonStandardSpeedOption.id === "ultrafast"
                                ? "Ultrafast Mode"
                                : "Fast Mode"}
                            </Text>
                            <Text style={styles.detailSubtitle}>
                              {nonStandardSpeedOption.id === "ultrafast"
                                ? "Switch between Standard and Ultrafast inference"
                                : "Higher speed at higher token cost"}
                            </Text>
                          </View>
                          <View style={[styles.toggleTrack, isFastOn && styles.toggleTrackActive]}>
                            <View
                              style={[styles.toggleThumb, isFastOn && styles.toggleThumbActive]}
                            />
                          </View>
                        </Pressable>
                      ) : null}

                      {costBreakdown ? (
                        <View style={styles.costSection}>
                          <Text style={styles.fieldLabel}>Cost</Text>
                          <View style={styles.costGrid}>
                            {costBreakdown.primary.map((cell) => (
                              <View key={cell.label} style={styles.costCell}>
                                <Text style={styles.costLabel}>{cell.label}</Text>
                                <Text style={styles.costValue}>{cell.value}</Text>
                              </View>
                            ))}
                          </View>
                        </View>
                      ) : null}
                    </View>
                  ) : (
                    <Text style={styles.emptyText}>Select a model family on the left.</Text>
                  )}
                </ScrollView>
              </View>
            )}

            <View style={styles.footerRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                onPress={() => setOpen(false)}
                style={styles.cancelButton}
              >
                <Text style={styles.cancelText}>Cancel</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={applySummary}
                disabled={applying || !catalog}
                onPress={handleApply}
                style={[
                  styles.applyButton,
                  (applying || !catalog) && styles.applyButtonDisabled,
                ]}
              >
                <Text style={styles.applyText}>{applySummary}</Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}
