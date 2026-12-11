import { useMemo } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProviderFailoverState } from "@getpaseo/protocol/provider-failover";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { StatusBadge } from "@/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  formatFailoverRouteRefLabel,
  type ProviderLabelLookup,
} from "@/screens/settings/provider-failover-form";

export interface ComposerProviderFailoverBadgeProps {
  failoverState: AgentProviderFailoverState | null | undefined;
  profiles?: readonly Pick<AgentProfile, "id" | "name">[] | null;
  providers?: readonly ProviderLabelLookup[] | null;
  onPress?: () => void;
}

function resolveFailoverBadgeLabelKey(isManual: boolean, isDeferred: boolean): string {
  if (isManual) {
    return isDeferred
      ? "providerFailover.badge.manualDeferred"
      : "providerFailover.badge.manualSwitched";
  }
  return isDeferred ? "providerFailover.badge.autoDeferred" : "providerFailover.badge.autoSwitched";
}

export function ComposerProviderFailoverBadge({
  failoverState,
  profiles,
  providers,
  onPress,
}: ComposerProviderFailoverBadgeProps) {
  const { t } = useTranslation();

  const content = useMemo(() => {
    if (!failoverState) {
      return null;
    }
    const isManual = failoverState.trigger === "manual_override";
    const isDeferred = failoverState.phase === "deferred_until_idle";
    const label = t(resolveFailoverBadgeLabelKey(isManual, isDeferred));
    const phaseLabel = isDeferred
      ? t("providerFailover.badge.phaseDeferred")
      : t("providerFailover.badge.phaseSwitched");
    const fromLabel = formatFailoverRouteRefLabel(failoverState.from, profiles, providers);
    const toLabel = formatFailoverRouteRefLabel(failoverState.to, profiles, providers);
    const tooltip = isManual
      ? t("providerFailover.badge.tooltipManual", {
          target: toLabel,
          phase: phaseLabel,
        })
      : t("providerFailover.badge.tooltipAuto", {
          from: fromLabel,
          target: toLabel,
          phase: phaseLabel,
        });
    return {
      isManual,
      label,
      tooltip,
      testID: isManual
        ? "composer-provider-failover-badge-manual"
        : "composer-provider-failover-badge-auto",
    };
  }, [failoverState, profiles, providers, t]);

  if (!content) {
    return null;
  }

  return (
    <Tooltip>
      {onPress ? (
        <TooltipTrigger
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={content.tooltip}
          testID={content.testID}
          style={styles.container}
        >
          <StatusBadge label={content.label} variant="warning" size="xs" />
        </TooltipTrigger>
      ) : (
        <TooltipTrigger asChild>
          <View
            style={styles.container}
            accessibilityLabel={content.tooltip}
            testID={content.testID}
          >
            <StatusBadge label={content.label} variant="warning" size="xs" />
          </View>
        </TooltipTrigger>
      )}
      <TooltipContent side="top" align="center" offset={8}>
        {content.tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flexShrink: 0,
    marginLeft: theme.spacing[1],
    justifyContent: "center",
  },
}));
