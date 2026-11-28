import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";

export function daemonConfigQueryKey(serverId: string | null) {
  return ["daemon-config", serverId] as const;
}

export function fastRouteModelKey(
  config: MutableDaemonConfig | null | undefined,
): string | undefined {
  const model = config?.mainControlAuxiliaryModel;
  if (model?.fastRouteEnabled === true && model.provider === "openai" && model.model?.trim()) {
    return JSON.stringify([model.provider, model.model]);
  }
}
