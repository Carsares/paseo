import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import type { ProviderFailoverConfig } from "@getpaseo/protocol/provider-failover";

export function daemonConfigQueryKey(serverId: string | null) {
  return ["daemon-config", serverId] as const;
}

/**
 * Builds a daemon config patch for automatic failover settings while explicitly omitting
 * `manualOverride` so saving thresholds or rules never overwrites live manual-override state.
 */
export function buildProviderFailoverConfigPatch(
  failover: Omit<ProviderFailoverConfig, "manualOverride">,
): MutableDaemonConfigPatch {
  const { manualOverride: _omitted, ...safeFailover } = failover as ProviderFailoverConfig;
  return { failover: safeFailover };
}

export function fastRouteModelKey(
  config: MutableDaemonConfig | null | undefined,
): string | undefined {
  const model = config?.mainControlAuxiliaryModel;
  if (model?.fastRouteEnabled === true && model.provider === "openai" && model.model?.trim()) {
    return JSON.stringify([model.provider, model.model]);
  }
}
