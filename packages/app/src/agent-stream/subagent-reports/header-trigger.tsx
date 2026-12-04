import { AlignJustify } from "lucide-react-native";
import { memo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { getSubagentReportsCopy } from "@/i18n/domains/subagent-reports";
import type { Theme } from "@/styles/theme";
import { buildSubagentReportScopeKey, useSubagentReportsStore } from "./store";

const ThemedOutlineIcon = withUnistyles(AlignJustify);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const warningIconMapping = (theme: Theme) => ({ color: theme.colors.statusWarning });
const MENU_OUTLINE_ICON = <ThemedOutlineIcon size={16} uniProps={mutedIconMapping} />;
const MENU_OUTLINE_WARNING_ICON = <ThemedOutlineIcon size={16} uniProps={warningIconMapping} />;

export interface SubagentReportsScopeRef {
  serverId: string;
  workspaceId: string;
  mainAgentId: string;
}

/**
 * Overflow menu (`⋯`) directory entry for wide (when collapsed), narrow desktop, compact, and
 * mobile widths. Automatically hides only while the wide-screen rail is explicitly expanded so the
 * header menu does not present a redundant drawer trigger.
 */
export const SubagentReportsMenuItem = memo(function SubagentReportsMenuItem({
  scope,
}: {
  scope: SubagentReportsScopeRef | null;
}) {
  const { i18n } = useTranslation();
  const copy = getSubagentReportsCopy(i18n.language);
  const scopeKey = scope ? buildSubagentReportScopeKey(scope) : null;
  const summary = useSubagentReportsStore((state) =>
    scopeKey ? state.summaryByScope[scopeKey] : undefined,
  );
  const handleSelect = useCallback(() => {
    if (!scopeKey) return;
    const state = useSubagentReportsStore.getState();
    const currentSummary = state.summaryByScope[scopeKey];
    const canDockWideRail =
      currentSummary?.canDockWideRail ?? currentSummary?.isWideRailDocked ?? false;
    if (canDockWideRail) {
      state.setRailCollapsed(scopeKey, false);
      return;
    }
    state.setDrawerOpen(scopeKey, true);
  }, [scopeKey]);

  if (!scopeKey || !summary || summary.totalCount === 0 || summary.isWideRailDocked) {
    return null;
  }

  const hasWarning = summary.warningCount > 0;

  return (
    <DropdownMenuItem
      testID="workspace-header-subagent-reports"
      leading={hasWarning ? MENU_OUTLINE_WARNING_ICON : MENU_OUTLINE_ICON}
      onSelect={handleSelect}
    >
      {copy.menuEntryLabel(summary.totalCount)}
    </DropdownMenuItem>
  );
});
