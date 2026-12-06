import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { View, Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { parseServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { CHAT_COLUMN_RAIL_DATASET } from "@/chat-rail";
import { FOOTER_HEIGHT } from "@/constants/layout";
import { invalidateAgentHistory } from "@/hooks/agent-history-query-key";
import { getAgentPanelCopy } from "@/i18n/domains/agent-panel";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { KeyboardTranslateView } from "@/keyboard/shift";
import { Button } from "@/components/ui/button";
import type { Theme } from "@/styles/theme";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { toErrorMessage } from "@/utils/error-messages";
import { applyLegacyDaemonWorkspaceOwnership } from "@/workspace/legacy-daemon-workspaces";

export interface ArchivedAgentUnarchiveResult {
  openModelPicker: boolean;
}

export interface ArchivedAgentCalloutProps {
  serverId: string;
  agentId: string;
  onUnarchived?: (result: ArchivedAgentUnarchiveResult) => void;
}

/**
 * Reuses the daemon's `refresh_agent_request` permission (`workspace.write`).
 * Legacy hosts that omit `permissions` remain permitted.
 */
export function hasUnarchiveAgentPermission(permissions: readonly string[] | undefined): boolean {
  return !permissions || permissions.includes("workspace.write");
}

function readLiveHostPermissions(
  client: Pick<DaemonClient, "getLastServerInfoMessage"> | null,
): readonly string[] | undefined {
  return client?.getLastServerInfoMessage?.()?.permissions;
}

function isAgentStillArchivedInStore(serverId: string, agentId: string): boolean {
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId) ?? null;
  return Boolean(agent?.archivedAt);
}

function acceptUnarchivedAgentInStore(serverId: string, hydrated: Agent): void {
  const store = useSessionStore.getState();
  if (!hydrated.archivedAt && hydrated.projectPlacement) {
    try {
      getHostRuntimeStore().acceptAgentSnapshot(serverId, hydrated);
      return;
    } catch {
      // Isolated sessions without a registered host directory fall back to direct store update.
    }
  }
  if (!hydrated.archivedAt) {
    store.setAgents(serverId, (previous) => {
      const next = new Map(previous);
      next.set(hydrated.id, hydrated);
      return next;
    });
    store.setAgentDetails(serverId, (previous) => {
      if (!previous.has(hydrated.id)) return previous;
      const next = new Map(previous);
      next.delete(hydrated.id);
      return next;
    });
    return;
  }
  store.setAgentDetails(serverId, (previous) => {
    const next = new Map(previous);
    next.set(hydrated.id, hydrated);
    return next;
  });
}

function ArchivedStatusNotice({
  canUnarchive,
  isConnected,
  missingPermissionText,
  offlineText,
}: {
  canUnarchive: boolean;
  isConnected: boolean;
  missingPermissionText: string;
  offlineText: string;
}) {
  if (!canUnarchive) {
    return (
      <Text style={styles.permissionText} testID="agent-unarchive-permission-notice">
        {missingPermissionText}
      </Text>
    );
  }
  if (!isConnected) {
    return (
      <Text style={styles.offlineText} testID="agent-unarchive-offline-notice">
        {offlineText}
      </Text>
    );
  }
  return null;
}

export function ArchivedAgentCallout({
  serverId,
  agentId,
  onUnarchived,
}: ArchivedAgentCalloutProps) {
  const { t, i18n } = useTranslation();
  const copy = getAgentPanelCopy(i18n.language);
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const [, setPermissionRevision] = useState(0);
  const [pendingIntent, setPendingIntent] = useState<"restore" | "switch-model" | null>(null);
  const [unarchiveError, setUnarchiveError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!client || typeof client.on !== "function") return;
    return client.on("status", ({ payload }) => {
      if (payload.status !== "server_info") return;
      if (parseServerInfoStatusPayload(payload)) {
        setPermissionRevision((revision) => revision + 1);
      }
    });
  }, [client]);

  const effectivePermissions = readLiveHostPermissions(client);
  const canUnarchive = hasUnarchiveAgentPermission(effectivePermissions);
  const isUnarchiving = pendingIntent !== null;
  const actionsDisabled = !client || !isConnected || !canUnarchive || isUnarchiving;

  const runUnarchive = useCallback(
    async (openModelPicker: boolean) => {
      if (!client || !isConnected || isUnarchiving) return;
      const livePermissions = readLiveHostPermissions(client);
      if (!hasUnarchiveAgentPermission(livePermissions)) {
        setUnarchiveError(copy.archived.missingPermission);
        return;
      }

      setPendingIntent(openModelPicker ? "switch-model" : "restore");
      setUnarchiveError(null);
      try {
        await client.refreshAgent(agentId);
        invalidateAgentHistory(queryClient, serverId);

        if (
          isAgentStillArchivedInStore(serverId, agentId) &&
          typeof client.fetchAgent === "function"
        ) {
          try {
            const fetched = await client.fetchAgent({ agentId });
            if (fetched) {
              const normalized = normalizeAgentSnapshot(fetched.agent, serverId);
              const hydrated: Agent = applyLegacyDaemonWorkspaceOwnership({
                serverId,
                agent: {
                  ...normalized,
                  projectPlacement: fetched.project,
                },
              });
              acceptUnarchivedAgentInStore(serverId, hydrated);
            }
          } catch {
            // The host already unarchived the agent; a directory broadcast will catch up if fetchAgent failed.
          }
        }

        onUnarchived?.({ openModelPicker });
      } catch (error) {
        if (mountedRef.current) {
          setUnarchiveError(toErrorMessage(error));
        }
      } finally {
        if (mountedRef.current) {
          setPendingIntent(null);
        }
      }
    },
    [
      agentId,
      client,
      copy.archived.missingPermission,
      isConnected,
      isUnarchiving,
      onUnarchived,
      queryClient,
      serverId,
    ],
  );

  const handleRestoreOnly = useCallback(() => {
    void runUnarchive(false);
  }, [runUnarchive]);

  const handleRestoreAndSwitch = useCallback(() => {
    void runUnarchive(true);
  }, [runUnarchive]);

  return (
    <KeyboardTranslateView style={styles.container}>
      <View style={styles.inputAreaContainer} dataSet={CHAT_COLUMN_RAIL_DATASET}>
        <View style={styles.inputAreaContent}>
          <View style={styles.calloutStack}>
            <View style={styles.callout} testID="archived-agent-callout">
              <View style={styles.copyColumn}>
                <Text style={styles.calloutText}>{t("agentPanel.archived.callout")}</Text>
                <Text style={styles.hintText}>{copy.archived.switchHint}</Text>
              </View>
              <View style={styles.actionsRow}>
                <Button
                  variant="secondary"
                  onPress={handleRestoreOnly}
                  disabled={actionsDisabled}
                  testID="archived-agent-unarchive"
                >
                  {pendingIntent === "restore"
                    ? copy.archived.restoring
                    : t("agentPanel.archived.unarchive")}
                </Button>
                {onUnarchived ? (
                  <Button
                    variant="outline"
                    onPress={handleRestoreAndSwitch}
                    disabled={actionsDisabled}
                    testID="archived-agent-unarchive-switch"
                  >
                    {pendingIntent === "switch-model"
                      ? copy.archived.restoring
                      : copy.archived.unarchiveAndSwitch}
                  </Button>
                ) : null}
              </View>
            </View>
            <ArchivedStatusNotice
              canUnarchive={canUnarchive}
              isConnected={isConnected}
              missingPermissionText={copy.archived.missingPermission}
              offlineText={copy.archived.offline}
            />
            {unarchiveError ? (
              <Text style={styles.errorText} testID="agent-unarchive-error">
                {unarchiveError}
              </Text>
            ) : null}
          </View>
        </View>
      </View>
    </KeyboardTranslateView>
  );
}

const styles = StyleSheet.create((theme: Theme) => ({
  container: {
    flexDirection: "column",
    position: "relative",
  },
  inputAreaContainer: {
    position: "relative",
    minHeight: FOOTER_HEIGHT,
    marginHorizontal: "auto",
    alignItems: "center",
    width: "100%",
    overflow: "visible",
    padding: theme.spacing[4],
  },
  inputAreaContent: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
  },
  callout: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius["2xl"],
    paddingVertical: {
      xs: theme.spacing[3],
      md: theme.spacing[4],
    },
    paddingHorizontal: {
      xs: theme.spacing[4],
      md: theme.spacing[6],
    },
  },
  copyColumn: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 180,
    gap: theme.spacing[1],
  },
  actionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  calloutStack: {
    gap: theme.spacing[2],
  },
  calloutText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  hintText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  permissionText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  offlineText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  errorText: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
})) as unknown as Record<string, object>;
