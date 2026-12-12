import { GPT_6_3_ASTRA } from "@omniroute/open-sse/config/gpt62Models.ts";
import { isAstraPlanRestricted } from "@/shared/services/codexModelMetadata";
import { getCodexClientVersion } from "@omniroute/open-sse/config/codexClient.ts";
import type { SyncedAvailableModel } from "@/lib/db/models";
import {
  compareCodexDiscoveryVersions,
  type CodexDiscoveryMode,
  type CodexDiscoverySource,
} from "@/shared/services/codexDiscoveryPolicy";
import {
  SAFE_OUTBOUND_FETCH_PRESETS,
  safeOutboundFetch,
  type SafeOutboundFetchGuard,
} from "@/shared/network/safeOutboundFetch";
import {
  reconcileCodexDiscoveryCatalog,
  type CodexDiscoveryModel,
  type CodexModelsFetch,
} from "./codex";

export function createCodexDiscoveryFetch(
  proxyConfig: unknown,
  guard: SafeOutboundFetchGuard
): CodexModelsFetch {
  return (url, init) =>
    safeOutboundFetch(url, {
      ...SAFE_OUTBOUND_FETCH_PRESETS.modelsDiscovery,
      guard,
      proxyConfig,
      ...init,
    });
}

export function createCodexCatalogReconciler(
  staticModels: Parameters<typeof reconcileCodexDiscoveryCatalog>[1],
  mode: CodexDiscoveryMode,
  providerData?: unknown
) {
  return (
    remoteModels: readonly (CodexDiscoveryModel | SyncedAvailableModel)[],
    source: CodexDiscoverySource = "live",
    fallbackWarning?: string
  ) => {
    const clientVersion = getCodexClientVersion();
    const catalog = reconcileCodexDiscoveryCatalog(
      remoteModels.map((model): CodexDiscoveryModel => ({
        ...model,
        owned_by: "codex",
        apiFormat: "responses",
        supportedEndpoints: ["responses"],
        discoverySource: source,
      })),
      staticModels,
      mode,
      clientVersion
    );
    const restricted = catalog.activeModels.find(
      (model) => model.id === GPT_6_3_ASTRA && isAstraPlanRestricted(model, providerData)
    );
    if (restricted) {
      catalog.activeModels = catalog.activeModels.filter((model) => model !== restricted);
      catalog.candidateModels.push({
        ...restricted,
        discoveryStatus: "incompatible",
        compatibilityReason: "plan-restricted",
      });
    }
    return {
      ...catalog,
      warning: buildCodexClientCompatibilityWarning(
        catalog.candidateModels,
        clientVersion,
        fallbackWarning
      ),
    };
  };
}

/** Explain only version-gated candidates from the catalog selected for this response. */
export function buildCodexClientCompatibilityWarning(
  candidateModels: readonly CodexDiscoveryModel[],
  clientVersion: string,
  fallbackWarning?: string
): string | undefined {
  const incompatibleModels = candidateModels.filter(
    (model) => model.compatibilityReason === "requires-newer-client" && model.minimalClientVersion
  );
  if (incompatibleModels.length === 0) return fallbackWarning;
  if (incompatibleModels.some((model) => model.id === GPT_6_3_ASTRA)) {
    const astra = incompatibleModels.find((model) => model.id === GPT_6_3_ASTRA);
    return [
      fallbackWarning,
      "GPT-6.3 Astra requires a newer Codex connector (" +
        astra?.minimalClientVersion +
        "). This connector reports " +
        clientVersion +
        ". Refresh discovery after upgrading OmniRoute.",
    ]
      .filter(Boolean)
      .join(" ");
  }

  const requiredVersion = incompatibleModels.reduce(
    (highest, model) =>
      (compareCodexDiscoveryVersions(model.minimalClientVersion!, highest) ?? 0) > 0
        ? model.minimalClientVersion!
        : highest,
    incompatibleModels[0].minimalClientVersion!
  );
  const modelIds = incompatibleModels
    .slice(0, 3)
    .map((model) => model.id)
    .join(", ");
  const remaining = incompatibleModels.length - 3;
  const summary = remaining > 0 ? `${modelIds}, and ${remaining} more` : modelIds;
  const warning =
    `Skipped ChatGPT/Codex models that require a newer HTTP client profile (${summary}). ` +
    `OmniRoute reports ${clientVersion}; this catalog requires at least ${requiredVersion}. ` +
    `Refresh model discovery to update the client profile automatically (unless CODEX_CLIENT_VERSION is set). If it remains too old, ` +
    `upgrade OmniRoute. If this release is otherwise protocol-compatible, temporarily set ` +
    `CODEX_CLIENT_VERSION=${requiredVersion} and restart. Installing Codex CLI is only relevant ` +
    `to the separate codex-app-server provider.`;
  return [fallbackWarning, warning].filter(Boolean).join(" ");
}

/** Report only models this account previously listed and has now stopped offering. */
export function codexRetirementSuggestions(
  previous: readonly { id: string }[],
  current: readonly { id: string; visibility?: string }[]
) {
  const before = new Set(previous.map(({ id }) => id));
  const after = new Set(current.map(({ id }) => id));
  const suggestions = [];
  for (const [prior, replacement] of [
    ["gpt-5.6-sol", "gpt-6.2-sol"],
    ["gpt-5.6-terra", "gpt-6.1-terra"],
  ] as const) {
    if (!before.has(prior) || after.has(prior)) continue;
    const available = current.some(
      (model) => model.id === replacement && model.visibility !== "hide"
    );
    suggestions.push({ prior, ...(available ? { replacement } : {}) });
  }
  return suggestions;
}
