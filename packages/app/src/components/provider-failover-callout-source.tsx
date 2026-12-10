import { useEffect, useMemo } from "react";
import { useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import { useAgentProfiles } from "@/agent-profiles";
import type { SidebarCalloutAction } from "@/components/sidebar-callout";
import { useSidebarCallouts } from "@/contexts/sidebar-callout-context";
import { useOptionalToast } from "@/contexts/toast-context";
import { useProviderFailoverStatus } from "@/data/provider-failover";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useEarliestOnlineHostServerId } from "@/runtime/host-runtime";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { toErrorMessage } from "@/utils/error-messages";
import { buildProviderFailoverCalloutPolicy } from "./provider-failover-callout-policy";

export function ProviderFailoverCalloutSource({
  serverId: explicitServerId,
}: { serverId?: string | null } = {}) {
  const { t } = useTranslation();
  const selection = useActiveWorkspaceSelection();
  const fallbackServerId = useEarliestOnlineHostServerId();
  const activeServerId = explicitServerId ?? selection?.serverId ?? fallbackServerId ?? null;

  const failover = useProviderFailoverStatus(activeServerId);
  const canQueryHost = failover.supported && failover.canReadDaemon;
  const { profiles } = useAgentProfiles(canQueryHost ? activeServerId : null);
  const snapshot = useProvidersSnapshot(canQueryHost ? activeServerId : null);
  const callouts = useSidebarCallouts();
  const toast = useOptionalToast();
  const router = useRouter();

  const providerLabels = useMemo(
    () =>
      (snapshot.entries ?? []).map((entry) => ({
        provider: entry.provider,
        label: entry.label,
        models: entry.models?.map((m) => ({ id: m.id, label: m.label })),
      })),
    [snapshot.entries],
  );

  const calloutPolicy = useMemo(() => {
    if (!canQueryHost || !activeServerId) {
      return null;
    }
    return buildProviderFailoverCalloutPolicy({
      serverId: activeServerId,
      status: failover.status,
      t,
      canManageDaemon: failover.canManageDaemon,
      profiles,
      providers: providerLabels,
    });
  }, [
    activeServerId,
    canQueryHost,
    failover.canManageDaemon,
    failover.status,
    profiles,
    providerLabels,
    t,
  ]);

  const handlePrimaryAction = useStableEvent(() => {
    if (!calloutPolicy || !failover.canManageDaemon) return;
    const action =
      calloutPolicy.kind === "manual_override"
        ? failover.clearManualOverride()
        : failover.resetCircuit({ scope: "all", clearManualOverride: false });
    void action.catch((error: unknown) => {
      const message = toErrorMessage(error) || t("providerFailover.actionError");
      toast?.error(message);
    });
  });

  const handleOpenSettings = useStableEvent(() => {
    if (!calloutPolicy) return;
    router.navigate(calloutPolicy.settingsRoute);
  });

  useEffect(() => {
    if (!calloutPolicy) {
      return;
    }

    const actions: SidebarCalloutAction[] = [];
    if (calloutPolicy.primaryActionLabel) {
      actions.push({
        label: calloutPolicy.primaryActionLabel,
        onPress: handlePrimaryAction,
        variant: "primary",
        disabled: failover.isMutating,
        testID: `${calloutPolicy.testID}-primary`,
      });
    }
    actions.push({
      label: calloutPolicy.secondaryActionLabel,
      onPress: handleOpenSettings,
      variant: calloutPolicy.primaryActionLabel ? "secondary" : "primary",
      testID: `${calloutPolicy.testID}-settings`,
    });

    return callouts.show({
      id: calloutPolicy.id,
      priority: calloutPolicy.priority,
      dismissible: calloutPolicy.dismissible,
      variant: calloutPolicy.variant,
      title: calloutPolicy.title,
      description: calloutPolicy.description,
      actions,
      testID: calloutPolicy.testID,
    });
  }, [calloutPolicy, callouts, failover.isMutating, handleOpenSettings, handlePrimaryAction]);

  return null;
}
