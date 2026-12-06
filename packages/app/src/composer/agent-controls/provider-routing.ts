import type { AgentProvider, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import {
  buildSelectorProvider,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";

interface AgentControlsSelectorProvidersInput {
  canSwitchProvider: boolean;
  /** Decouples catalog visibility from idle/switchability so CLIs remain browsable while running or restricted. */
  canBrowseProviders?: boolean;
  agentProvider: string | undefined;
  snapshotEntries: ProviderSnapshotEntry[] | undefined;
  snapshotSelectedEntry: ProviderSnapshotEntry | null;
  fallbackProviders: ProviderSelectorProvider[];
  isConnected: boolean;
}

export function resolveAgentControlsSelectorProviders(
  input: AgentControlsSelectorProvidersInput,
): ProviderSelectorProvider[] {
  // Keep the active model's label available even if its provider was disabled.
  const singleProviderList = input.snapshotSelectedEntry
    ? [buildSelectorProvider(input.snapshotSelectedEntry, input.isConnected)]
    : input.fallbackProviders;
  const allowCatalog = input.canBrowseProviders ?? input.canSwitchProvider;
  if (!allowCatalog) {
    return singleProviderList;
  }

  const allSelectable = (input.snapshotEntries ?? [])
    .filter((entry) => entry.enabled)
    .map((entry) => buildSelectorProvider(entry, input.isConnected));
  if (input.agentProvider && !allSelectable.some((entry) => entry.id === input.agentProvider)) {
    return [...singleProviderList, ...allSelectable];
  }
  return allSelectable;
}

interface AgentControlsProfileProvidersInput {
  canSwitchProvider: boolean;
  /** Decouples preset catalog visibility from idle/switchability. */
  canBrowseProviders?: boolean;
  agentProvider: string | undefined;
  snapshotEntries: ProviderSnapshotEntry[] | undefined;
}

export function resolveAgentControlsProfileProviders(
  input: AgentControlsProfileProvidersInput,
): string[] {
  const { agentProvider, canBrowseProviders, canSwitchProvider, snapshotEntries } = input;
  const allowCatalog = canBrowseProviders ?? canSwitchProvider;
  if (!allowCatalog) {
    return agentProvider ? [agentProvider] : [];
  }

  const providers = new Set(
    (snapshotEntries ?? [])
      .filter((entry) => entry.enabled && entry.status === "ready")
      .map((entry) => entry.provider),
  );
  if (agentProvider) {
    providers.add(agentProvider);
  }
  return [...providers];
}

interface AgentModelSelectionRoutingInput {
  currentProvider: string | undefined;
  nextProvider: AgentProvider;
  modelId: string;
  selectSameProviderModel: (modelId: string) => Promise<void>;
  handoffToProvider?: (selection: { provider: AgentProvider; modelId: string }) => Promise<boolean>;
  persistCrossProviderModelPreference?: (provider: AgentProvider, modelId: string) => Promise<void>;
}

export async function routeAgentModelSelection(
  input: AgentModelSelectionRoutingInput,
): Promise<void> {
  if (!input.currentProvider) {
    return;
  }

  const targetProvider = input.nextProvider.trim() || input.currentProvider;
  if (targetProvider === input.currentProvider) {
    await input.selectSameProviderModel(input.modelId);
    return;
  }

  const didSwitch = await input.handoffToProvider?.({
    provider: targetProvider,
    modelId: input.modelId,
  });
  if (didSwitch) {
    await input.persistCrossProviderModelPreference?.(targetProvider, input.modelId);
  }
}
