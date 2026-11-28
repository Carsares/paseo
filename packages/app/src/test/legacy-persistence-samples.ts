import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";

// Main Control predates the Topic Workbench. This handshake has no Workbench flag.
export const legacyHostServerInfo = {
  status: "server_info",
  serverId: "sample-legacy-host",
  hostname: null,
  version: "0.17.0",
  features: { agentCreateAsMain: true },
} satisfies ServerInfoStatusPayload;
