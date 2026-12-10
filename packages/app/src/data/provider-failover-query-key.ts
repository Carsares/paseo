export function providerFailoverStatusQueryKey(serverId: string | null) {
  return ["provider-failover-status", serverId] as const;
}
