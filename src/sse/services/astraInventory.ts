import { getSyncedAvailableModelsForConnection } from "@/lib/db/models";
import { getProviderConnectionById } from "@/lib/db/providers";
import { toProviderConnection } from "@/lib/db/providers/lazyConnectionView";
import {
  GPT_6_3_ASTRA,
  isAstraSlug,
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
  version?: string
) {
  if (connection.syncedModelsAt && !isSyncedAtFresh(connection.syncedModelsAt))
    return "stale-discovery";
  if (!model) return "missing-model";
  if (model.discoverySource !== "live" || model.catalogOrigin === "registry")
    return "account-unverified";
  if (isAstraPlanRestricted(model, connection.providerSpecificData)) return "plan-restricted";
  // Only dispatch knows the effective version, including caller headers and overrides.
  if (!version) return model.supportedInApi === false ? "api-not-supported" : "available";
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
  if (!isAstraSlug(raw)) return false;
  const selector = splitCodexGptReasoningSelector(raw);
  const literal =
    Boolean(selector) &&
    Object.entries(catalogs).some(
      ([id, models]) =>
        activePoolIds.has(id) &&
        models.some((model) => model.id === raw && model.discoverySource === "live")
    );
  const target = literal ? raw : GPT_6_3_ASTRA;
  const effort = literal ? undefined : selector?.effort;
  for (const connection of connections) {
    if (connection.provider !== "codex") continue;
    const model = catalogs[connection.id]?.find((model) => model.id === target);
    const eligible =
      astraAvailability(model, connection) === "available" &&
      (!effort || model?.supportedThinkingEfforts?.includes(effort));
    advertised.set(connection.id, new Set(eligible ? [target] : []));
  }
  return true;
}

function catalogSnapshot(
  model: SyncedAvailableModel | undefined,
  connection: ProviderConnectionView,
  raw: string
) {
  return {
    id: model?.id ?? raw,
    status: astraAvailability(model, connection),
    minimalClientVersion: model?.minimalClientVersion,
    efforts: model?.supportedThinkingEfforts,
    fast: Boolean(
      model?.serviceTiers?.some((tier) => tier.id === "priority") ||
      model?.additionalSpeedTiers?.includes("fast")
    ),
  };
}

/** Recheck the selected connection after any lease wait. Never persist this snapshot. */
export async function selectedAstraCatalog(
  connection: ProviderConnectionView,
  requestedModel?: string | null
) {
  if (connection.provider !== "codex" || !requestedModel) return {};
  const raw = requestedModel.slice(requestedModel.lastIndexOf("/") + 1);
  if (!isAstraSlug(raw)) return {};
  const rows = await getSyncedAvailableModelsForConnection("codex", connection.id);
  const model = rows.find((row) => row.id === raw) ?? rows.find((row) => row.id === GPT_6_3_ASTRA);
  return { astraCatalog: catalogSnapshot(model, connection, raw) };
}

/** Quota preflight can outlast a discovery refresh. Recheck the exact selected slug. */
export async function refreshAstraCatalog(credentials: object, connectionId: string) {
  if (!("astraCatalog" in credentials)) return;
  const prior = credentials.astraCatalog;
  if (!prior || typeof prior !== "object" || !("id" in prior) || typeof prior.id !== "string")
    return;
  const active = toProviderConnection(await getProviderConnectionById(connectionId));
  if (!active?.isActive || active.provider !== "codex") {
    credentials.astraCatalog = { id: prior.id, status: "missing-model", fast: false };
    return;
  }
  const rows = await getSyncedAvailableModelsForConnection("codex", connectionId);
  credentials.astraCatalog = catalogSnapshot(
    rows.find((row) => row.id === prior.id),
    active,
    prior.id
  );
}
