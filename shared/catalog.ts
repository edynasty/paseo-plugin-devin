import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const DEVIN_PROVIDER_ID = "devin-acp";
export const FUSION_MODEL_ID = "fusion";
export const ADAPTIVE_MODEL_ID = "adaptive";

export const OPTION_FUSION_LEAD = "fusion_lead";
export const OPTION_FUSION_SIDEKICK = "fusion_sidekick";
export const OPTION_SPEED = "speed";

export const effortOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
});

export const speedOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
});

export const devinSingleModelSchema = z.object({
  id: z.string(),
  familyUid: z.string(),
  label: z.string(),
  description: z.string().optional(),
  section: z.enum(["special", "recommended", "other"]),
  maxContextTokens: z.number().optional(),
  costTier: z.string().optional(),
  fastCostTier: z.string().optional(),
  standardCostSummary: z.string().optional(),
  fastCostSummary: z.string().optional(),
  efforts: z.array(effortOptionSchema),
  defaultEffort: z.string().optional(),
  speeds: z.array(speedOptionSchema),
  defaultSpeed: z.string().optional(),
  isNew: z.boolean().optional(),
  isBeta: z.boolean().optional(),
});

export const devinFusionPairingSchema = z.object({
  leadId: z.string(),
  sidekickId: z.string(),
  acpModelId: z.string(),
  supportsFast: z.boolean(),
  standardCostTier: z.string().optional(),
  fastCostTier: z.string().optional(),
  standardCostSummary: z.string().optional(),
  fastCostSummary: z.string().optional(),
});

export const devinFusionLeadSchema = z.object({
  id: z.string(),
  label: z.string(),
  maxContextTokens: z.number().optional(),
  costTier: z.string().optional(),
  efforts: z.array(effortOptionSchema),
  defaultEffort: z.string().optional(),
  fixedEffortLabel: z.string().optional(),
  sidekickIds: z.array(z.string()),
  defaultSidekickId: z.string(),
});

export const devinFusionSidekickSchema = z.object({
  id: z.string(),
  label: z.string(),
  shortLabel: z.string(),
  costTier: z.string().optional(),
});

export const devinFusionCatalogSchema = z.object({
  description: z.string(),
  defaultLeadId: z.string(),
  defaultSidekickId: z.string(),
  leads: z.array(devinFusionLeadSchema),
  sidekicks: z.array(devinFusionSidekickSchema),
  pairings: z.array(devinFusionPairingSchema),
});

export const devinUiCatalogSchema = z.object({
  models: z.array(devinSingleModelSchema),
  fusion: devinFusionCatalogSchema.nullable(),
  defaultModelId: z.string().optional(),
  updatedAt: z.number(),
});

export type DevinEffortOption = z.infer<typeof effortOptionSchema>;
export type DevinSpeedOption = z.infer<typeof speedOptionSchema>;
export type DevinSingleModel = z.infer<typeof devinSingleModelSchema>;
export type DevinFusionPairing = z.infer<typeof devinFusionPairingSchema>;
export type DevinFusionLead = z.infer<typeof devinFusionLeadSchema>;
export type DevinFusionSidekick = z.infer<typeof devinFusionSidekickSchema>;
export type DevinFusionCatalog = z.infer<typeof devinFusionCatalogSchema>;
export type DevinUiCatalog = z.infer<typeof devinUiCatalogSchema>;

export const devinCatalogRpc = defineRpc({
  name: "devin.catalog",
  input: z.object({
    refresh: z.boolean().optional(),
  }),
  output: devinUiCatalogSchema,
});
