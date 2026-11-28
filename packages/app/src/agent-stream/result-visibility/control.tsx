import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SettingsSelect } from "@/components/settings";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { useAppSettings, type ChatDisplay } from "@/hooks/use-settings";

const QUICK_DISPLAYS: readonly ChatDisplay[] = ["full", "hideSuccessful", "zen"];
const SETTINGS_DISPLAYS: readonly ChatDisplay[] = [
  "full",
  "collapseToolCalls",
  "collapseTurns",
  "hideSuccessful",
  "zen",
];

function useChatDisplayCopy() {
  const { t, i18n } = useTranslation();
  const isChinese = i18n.language?.startsWith("zh");
  const options: Record<ChatDisplay, string> = {
    full: t("settings.general.chatDisplay.options.full"),
    collapseToolCalls: t("settings.general.chatDisplay.options.collapseToolCalls"),
    collapseTurns: t("settings.general.chatDisplay.options.collapseTurns"),
    hideSuccessful: isChinese ? "自动收起成功" : "Hide Successful",
    zen: "Zen",
  };
  return {
    label: t("settings.general.chatDisplay.label"),
    hint: t("settings.general.chatDisplay.description"),
    options,
    quickFull: isChinese ? "全部" : options.full,
  };
}

interface ChatResultVisibilityControlProps {
  value: ChatDisplay;
  onValueChange(value: ChatDisplay): void;
}

export function ChatResultVisibilityControl({
  value,
  onValueChange,
}: ChatResultVisibilityControlProps) {
  const copy = useChatDisplayCopy();
  return (
    <SettingsSelect<ChatDisplay>
      label={copy.label}
      hint={copy.hint}
      value={value}
      options={SETTINGS_DISPLAYS.map((display) => ({
        value: display,
        label: copy.options[display],
      }))}
      onValueChange={onValueChange}
    />
  );
}

interface ChatDisplayMenuItemProps extends ChatResultVisibilityControlProps {
  label: string;
  disabled: boolean;
  selected: boolean;
}

function ChatDisplayMenuItem({
  value,
  label,
  disabled,
  selected,
  onValueChange,
}: ChatDisplayMenuItemProps) {
  const select = useCallback(() => onValueChange(value), [onValueChange, value]);
  return (
    <DropdownMenuItem disabled={disabled} selected={selected} onSelect={select}>
      {label}
    </DropdownMenuItem>
  );
}

export function ChatResultVisibilityMenuItems() {
  const { settings, updateSettings, isLoading } = useAppSettings();
  const copy = useChatDisplayCopy();
  const current = settings.chatDisplay;
  const currentIsInMenu = QUICK_DISPLAYS.includes(current);
  const label = currentIsInMenu ? copy.label : `${copy.label} · ${copy.options[current]}`;
  const changeDisplay = useCallback(
    (chatDisplay: ChatDisplay) => void updateSettings({ chatDisplay }),
    [updateSettings],
  );

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>{label}</DropdownMenuLabel>
      {QUICK_DISPLAYS.map((value) => (
        <ChatDisplayMenuItem
          key={value}
          value={value}
          label={value === "full" ? copy.quickFull : copy.options[value]}
          disabled={isLoading}
          selected={current === value}
          onValueChange={changeDisplay}
        />
      ))}
      <DropdownMenuSeparator />
    </>
  );
}
