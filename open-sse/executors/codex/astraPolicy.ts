import {
  GPT_6_3_ASTRA,
  GPT_6_3_ASTRA_EFFORTS,
  splitCodexGptReasoningSelector,
} from "../../config/gpt62Models.ts";
import { compareDottedTriple, resolveCodexAdvertisedVersion } from "../../config/codexClient.ts";
import { getThinkingBudgetConfig, ThinkingMode } from "../../services/thinkingBudget.ts";
import { getForcedReasoningEffort } from "../../utils/reasoningRuleContext.ts";
import type { ExecuteInput } from "../base.ts";
import { applyCodexReasoningSelection } from "./reasoningPolicy.ts";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function isAstraRequest(model: string) {
  return (
    model === GPT_6_3_ASTRA ||
    splitCodexGptReasoningSelector(model)?.baseModel === GPT_6_3_ASTRA ||
    /^gpt-6\.3-astra(?:-(?:none|minimal|ultra|persistent|ultrafast)|\s*\((?:none|minimal|ultra|persistent|ultrafast)\))$/i.test(
      model
    )
  );
}

/** Check the selected connection before any network I/O, including remote image loading. */
export function validateAstraRequest(
  input: ExecuteInput,
  appServer: boolean,
  apiKeyTier: string | undefined | null,
  connectionDefault?: string,
  connectionTier?: string
): string | null {
  if (appServer) return "GPT-6.3 Astra requires the Codex OAuth Responses transport.";
  const { credentials, model } = input;
  const providerData = credentials.providerSpecificData;
  const metadata = record(providerData?._omnirouteCodexThinking);
  const literal = metadata.model === model && Array.isArray(metadata.supportedThinkingEfforts);
  const target = literal ? model : (splitCodexGptReasoningSelector(model)?.baseModel ?? model);
  const catalog = credentials.astraCatalog;
  if (catalog && (catalog.id !== target || catalog.status !== "available")) {
    return "GPT-6.3 Astra is unavailable on this connection. Refresh its catalog.";
  }
  if (
    catalog?.minimalClientVersion &&
    compareDottedTriple(
      resolveCodexAdvertisedVersion(input.clientHeaders),
      catalog.minimalClientVersion
    ) < 0
  ) {
    return "The selected Codex client is too old for GPT-6.3 Astra.";
  }
  if (target !== GPT_6_3_ASTRA && !literal) return "Select a supported GPT-6.3 Astra effort.";
  const levels =
    catalog?.efforts ??
    (Array.isArray(metadata.supportedThinkingEfforts)
      ? metadata.supportedThinkingEfforts
      : GPT_6_3_ASTRA_EFFORTS);
  const body = record(input.body);
  const tier = apiKeyTier ?? body.service_tier ?? body.serviceTier ?? connectionTier;
  if (typeof tier === "string" && tier.trim().toLowerCase() === "ultrafast") {
    return "Ultrafast is unavailable for GPT-6.3 Astra.";
  }
  if (
    typeof tier === "string" &&
    ["priority", "fast"].includes(tier.trim().toLowerCase()) &&
    catalog?.fast !== true
  )
    return "Fast requires an account catalog that lists GPT-6.3 Astra with Fast service.";
  const preview = { ...body, reasoning: { ...record(body.reasoning) } };
  const defaults = getThinkingBudgetConfig().mode === ThinkingMode.PASSTHROUGH;
  applyCodexReasoningSelection(
    model,
    preview,
    metadata,
    defaults ? connectionDefault : undefined,
    defaults,
    getForcedReasoningEffort(credentials)
  );
  const effort = record(preview.reasoning).effort;
  if (
    effort !== undefined &&
    !GPT_6_3_ASTRA_EFFORTS.some((value) => value === effort && levels.includes(value))
  ) {
    return "This account does not offer the requested GPT-6.3 Astra effort. Select a supported fixed level.";
  }
  return null;
}
