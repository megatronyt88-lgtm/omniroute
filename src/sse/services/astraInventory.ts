import { getSyncedAvailableModelsForConnection } from "@/lib/db/models";
import { getCodexClientVersion } from "@omniroute/open-sse/config/codexClient.ts";
import {
  GPT_6_3_ASTRA,
  splitCodexGptReasoningSelector,
} from "@omniroute/open-sse/config/gpt62Models.ts";
import type { SyncedAvailableModel, SyncedAvailableModelsByConnection } from "@/lib/db/models";
import { isSyncedAtFresh } from "@/lib/db/models/syncedCatalogFreshness";
import type { ProviderConnectionView } from "@/lib/db/providers/lazyConnectionView";
import { classifyCodexDiscoveryModel } from "@/shared/services/codexDiscoveryPolicy";
import { isAstraPlanRestricted } from "@/shared/services/codexModelMetadata";

export function astraAvailability(
  model: SyncedAvailableModel | undefined,
  connection: Pick<ProviderConnectionView, "providerSpecificData" | "syncedModelsAt">,
  version = getCodexClientVersion()
) {
  if (connection.syncedModelsAt && !isSyncedAtFresh(connection.syncedModelsAt))
    return "stale-discovery";
  if (!model) return "missing-model";
  if (model.discoverySource === "github" || model.catalogOrigin === "registry")
    return "account-unverified";
  if (isAstraPlanRestricted(model, connection.providerSpecificData)) return "plan-restricted";
  const result = classifyCodexDiscoveryModel(model, {
    source: "live",
    mode: "safe",
    implementedClientVersion: version,
  });
  if (result.status !== "active") return result.reason;
  return "available";
}

/** A live response from one account does not authorize the other accounts in the pool. */
export function collectAstraInventory(
  requestedModel: string,
  connections: ProviderConnectionView[],
  catalogs: SyncedAvailableModelsByConnection,
  activePoolIds: ReadonlySet<string>,
  advertised: Map<string, Set<string>>
) {
  const raw = requestedModel.slice(requestedModel.lastIndexOf("/") + 1);
  const selector = splitCodexGptReasoningSelector(raw);
  if ((selector?.baseModel ?? raw) !== GPT_6_3_ASTRA) return false;
  const hasCatalog = Object.keys(catalogs).some((id) => activePoolIds.has(id));
  // Preserve a literal catalog slug even if another account only offers the base model.
  const literal =
    selector &&
    Object.entries(catalogs).some(
      ([id, models]) => activePoolIds.has(id) && models.some((model) => model.id === raw)
    );
  const target = literal ? raw : GPT_6_3_ASTRA;
  for (const connection of connections) {
    if (connection.provider !== "codex") continue;
    if (!hasCatalog && !connection.syncedModelsAt) continue;
    const model = catalogs[connection.id]?.find((model) => model.id === target);
    const eligible =
      astraAvailability(model, connection) === "available" &&
      (!selector ||
        literal ||
        !model?.supportedThinkingEfforts ||
        model.supportedThinkingEfforts.includes(selector.effort));
    advertised.set(connection.id, new Set(eligible ? [target] : []));
  }
  return true;
}

/** Recheck the selected connection after any lease wait. Never persist this snapshot. */
export async function selectedAstraCatalog(
  connection: ProviderConnectionView,
  requestedModel?: string | null
) {
  if (connection.provider !== "codex" || !requestedModel) return {};
  const raw = requestedModel.slice(requestedModel.lastIndexOf("/") + 1);
  if ((splitCodexGptReasoningSelector(raw)?.baseModel ?? raw) !== GPT_6_3_ASTRA) return {};
  const rows = await getSyncedAvailableModelsForConnection("codex", connection.id);
  if (!rows.length && !connection.syncedModelsAt) return {};
  const model = rows.find((row) => row.id === raw) ?? rows.find((row) => row.id === GPT_6_3_ASTRA);
  return {
    astraCatalog: {
      id: model?.id ?? raw,
      status: astraAvailability(model, connection),
      minimalClientVersion: model?.minimalClientVersion,
      efforts: model?.supportedThinkingEfforts,
      fast: Boolean(
        model?.serviceTiers?.some((tier) => tier.id === "priority") ||
        model?.additionalSpeedTiers?.includes("fast")
      ),
    },
  };
}
