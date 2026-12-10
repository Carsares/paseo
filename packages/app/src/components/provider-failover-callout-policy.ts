import type { TFunction } from "i18next";
import type {
  ProviderFailoverCircuitEntry,
  ProviderFailoverStatus,
} from "@getpaseo/protocol/provider-failover";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { SidebarCalloutVariant } from "@/components/sidebar-callout";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";
import {
  formatFailoverTargetLabel,
  type ProviderLabelLookup,
} from "@/screens/settings/provider-failover-form";

export interface ProviderFailoverCalloutPolicy {
  id: string;
  kind: "manual_override" | "circuit";
  priority: number;
  dismissible: boolean;
  variant: SidebarCalloutVariant;
  title: string;
  description: string;
  primaryActionLabel: string | null;
  secondaryActionLabel: string;
  settingsRoute: ReturnType<typeof buildSettingsHostSectionRoute>;
  testID: string;
}

function isTrippedCircuit(entry: ProviderFailoverCircuitEntry): boolean {
  return entry.state === "OPEN" || entry.state === "HALF_OPEN";
}

function formatCircuitSource(entry: ProviderFailoverCircuitEntry): string {
  const parts = [entry.provider];
  if (entry.model) parts.push(entry.model);
  if (entry.serviceTier) parts.push(entry.serviceTier);
  return parts.join(" · ");
}

export function buildProviderFailoverCalloutPolicy(input: {
  serverId: string;
  status: ProviderFailoverStatus | null | undefined;
  t: TFunction;
  canManageDaemon?: boolean;
  profiles?: readonly Pick<AgentProfile, "id" | "name">[] | null;
  providers?: readonly ProviderLabelLookup[] | null;
}): ProviderFailoverCalloutPolicy | null {
  const { serverId, status, t, canManageDaemon = true, profiles, providers } = input;
  if (!serverId || !status) {
    return null;
  }

  const settingsRoute = buildSettingsHostSectionRoute(serverId, "failover");

  if (status.manualOverride.enabled) {
    const isActive = status.manualOverride.active;
    const targetLabel =
      formatFailoverTargetLabel(status.manualOverride.target, profiles, providers) ||
      t("providerFailover.manualOverride.title");
    const scopeLabel =
      status.manualOverride.scope === "all"
        ? t("providerFailover.manualOverride.scopeAll")
        : t("providerFailover.manualOverride.scopeMainControl");

    return {
      id: `provider-failover:manual:${serverId}`,
      kind: "manual_override",
      priority: 95,
      dismissible: false,
      variant: isActive ? "default" : "error",
      title: isActive
        ? t("providerFailover.callout.manualTitle")
        : t("providerFailover.callout.manualInvalidTitle"),
      description: isActive
        ? t("providerFailover.callout.manualDescription", {
            scope: scopeLabel,
            target: targetLabel,
          })
        : t("providerFailover.callout.manualInvalidDescription", {
            scope: scopeLabel,
          }),
      primaryActionLabel: canManageDaemon ? t("providerFailover.callout.manualCancel") : null,
      secondaryActionLabel: t("providerFailover.callout.openSettings"),
      settingsRoute,
      testID: "sidebar-callout-provider-failover-manual",
    };
  }

  const tripped = status.circuits.filter(isTrippedCircuit);
  if (tripped.length === 0) {
    return null;
  }

  let description: string;
  if (tripped.length === 1) {
    const first = tripped[0]!;
    const source = formatCircuitSource(first);
    const stateLabel = t(`providerFailover.status.states.${first.state}`);
    const targetLabel = formatFailoverTargetLabel(first.activeTarget, profiles, providers);
    description = targetLabel
      ? t("providerFailover.callout.circuitDescriptionSingle", {
          source,
          state: stateLabel,
          target: targetLabel,
        })
      : t("providerFailover.callout.circuitDescriptionNoTarget", {
          source,
          state: stateLabel,
        });
  } else {
    const sources = tripped.slice(0, 3).map(formatCircuitSource).join(", ");
    description = t("providerFailover.callout.circuitDescriptionMultiple", {
      count: tripped.length,
      sources,
    });
  }

  return {
    id: `provider-failover:circuit:${serverId}`,
    kind: "circuit",
    priority: 85,
    dismissible: true,
    variant: "error",
    title: t("providerFailover.callout.circuitTitle"),
    description,
    primaryActionLabel: canManageDaemon ? t("providerFailover.callout.resetCircuits") : null,
    secondaryActionLabel: t("providerFailover.callout.openSettings"),
    settingsRoute,
    testID: "sidebar-callout-provider-failover-circuit",
  };
}
