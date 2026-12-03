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
 * Single unified on-demand directory entry embedded inside the existing workspace overflow menu
 * (`⋯`) for both `WorkspaceHeaderMenuDesktop` (all widths) and `WorkspaceHeaderMenuMobile`.
 * Adds 0 new header buttons, header rows, or persistent rails.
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
  const setDrawerOpen = useSubagentReportsStore((state) => state.setDrawerOpen);

  const handleSelect = useCallback(() => {
    if (!scopeKey) return;
    setDrawerOpen(scopeKey, true);
  }, [scopeKey, setDrawerOpen]);

  if (!scopeKey || !summary || summary.totalCount === 0) {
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
