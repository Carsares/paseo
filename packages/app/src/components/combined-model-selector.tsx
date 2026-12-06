import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type { AgentProfilePicker, AgentProfileSeed } from "@/agent-profiles";
import { ComboboxTrigger } from "@/components/ui/combobox-trigger";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { StatusBadge } from "@/components/ui/status-badge";
import { Combobox, type ComboboxOption, type ComboboxProps } from "@/components/ui/combobox";
import { ModelBrowser, ModelProviderGlyph, useModelBrowser } from "@/components/model-browser";
import {
  resolveModelBrowserScrolling,
  type ModelBrowserPendingSwitch,
} from "@/components/model-browser-view";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import {
  TOOLBAR_GLYPH_SIZES,
  toolbarContentSlot,
  type ToolbarGlyph,
} from "@/components/ui/control-geometry";

import { useKeyboardToggle, type KeyboardToggleAction } from "@/hooks/use-keyboard-toggle";

const EMPTY_COMBOBOX_OPTIONS: ComboboxOption[] = [];
const DEFAULT_TRIGGER_DECORATION = { showCaret: true, tooltip: undefined };
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const foregroundMutedMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

function noop() {}

interface CombinedModelSelectorProps {
  providers: ProviderSelectorProvider[];
  selectedProvider: string;
  selectedModel: string;
  onSelect: (provider: AgentProvider, modelId: string) => void;
  isLoading: boolean;
  profiles?: AgentProfilePicker | null;
  onApplyProfile?: (profileId: string) => void;
  onEditProfiles?: () => void;
  onCreateProfile?: (seed: AgentProfileSeed) => void;
  onEditProfile?: (profileId: string) => void;
  renderTrigger?: (input: {
    selectedModelLabel: string;
    onPress: () => void;
    disabled: boolean;
    isOpen: boolean;
    hovered: boolean;
    pressed: boolean;
  }) => React.ReactNode;
  toggleAction?: KeyboardToggleAction;
  onOpen?: () => void;
  onClose?: () => void;
  onRetryProvider?: (provider: AgentProvider) => void;
  isRetryingProvider?: boolean;
  onManageProviders?: () => void;
  hasUninstalledProviders?: boolean;
  pendingSwitch?: ModelBrowserPendingSwitch | null;
  banner?: ReactNode;
  disabled?: boolean;
  serverId?: string | null;
  desktopPlacement?: ComboboxProps["desktopPlacement"];
  desktopMinWidth?: number;
  /**
   * Render the custom trigger as a full-width form field: the outer Pressable
   * becomes a transparent passthrough that stretches its child edge-to-edge and
   * stops painting its own hover/pressed background and rounded corners. The
   * trigger itself owns the field visuals and reads hovered/pressed to show its
   * active state. Without this the trigger stays a content-width toolbar chip
   * (the composer's layout).
   */
  triggerFill?: boolean;
  toolbar?: {
    glyph: ToolbarGlyph;
    showCaret: boolean;
    tooltip?: ReactNode;
  };
}

function resolvePendingTargetLabel(pendingSwitch: ModelBrowserPendingSwitch | null): string | null {
  if (!pendingSwitch) return null;
  return pendingSwitch.modelLabel ?? pendingSwitch.providerLabel ?? pendingSwitch.provider;
}

function DefaultModelSelectorTrigger({
  anchorRef,
  disabled,
  onPress,
  triggerStyle,
  selectedModelLabel,
  triggerLabel,
  selectedProvider,
  serverId,
  toolbar,
  pendingTargetLabel,
}: {
  anchorRef: React.RefObject<View | null>;
  disabled: boolean;
  onPress: () => void;
  triggerStyle: ComponentProps<typeof ComboboxTrigger>["style"];
  selectedModelLabel: string;
  triggerLabel: string;
  selectedProvider: string;
  serverId: string | null;
  toolbar: CombinedModelSelectorProps["toolbar"];
  pendingTargetLabel: string | null;
}) {
  const { t } = useTranslation();
  const { showCaret, tooltip } = toolbar ?? DEFAULT_TRIGGER_DECORATION;
  return (
    <ComboboxTrigger
      ref={anchorRef}
      collapsable={false}
      disabled={disabled}
      onPress={onPress}
      style={triggerStyle}
      accessibilityRole="button"
      accessibilityLabel={t("modelSelector.selectedModel", {
        model: selectedModelLabel,
      })}
      testID="combined-model-selector"
      chevron={showCaret === false ? null : undefined}
      tooltip={tooltip}
    >
      {selectedProvider.trim().length > 0 ? (
        <View style={toolbar ? styles.toolbarGlyph : styles.glyph}>
          <ModelProviderGlyph
            provider={selectedProvider}
            serverId={serverId}
            size={toolbar?.glyph.size ?? ICON_SIZE.md}
            strokeWidth={toolbar?.glyph.strokeWidth}
            tone={toolbar?.glyph.tone}
          />
        </View>
      ) : null}
      <Text style={styles.triggerText} numberOfLines={1} ellipsizeMode="tail">
        {triggerLabel}
      </Text>
      {pendingTargetLabel ? (
        <View testID="combined-model-selector-pending-switch">
          <StatusBadge
            size="xs"
            variant="warning"
            label={t("topicWorkbench.modelSwitch.pendingTriggerBadge", {
              target: pendingTargetLabel,
            })}
          />
        </View>
      ) : null}
    </ComboboxTrigger>
  );
}

export function CombinedModelSelector({
  providers,
  selectedProvider,
  selectedModel,
  onSelect,
  isLoading,
  profiles = null,
  onApplyProfile,
  onEditProfiles,
  onCreateProfile,
  onEditProfile,
  renderTrigger,
  toggleAction,
  onOpen,
  onClose,
  onRetryProvider,
  isRetryingProvider = false,
  onManageProviders,
  hasUninstalledProviders = false,
  pendingSwitch = null,
  banner,
  disabled = false,
  serverId = null,
  desktopPlacement,
  desktopMinWidth,
  triggerFill = false,
  toolbar,
}: CombinedModelSelectorProps) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const modelBrowserScrolling = resolveModelBrowserScrolling({ isNative, isCompact });
  const anchorRef = useRef<View>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [isContentReady, setIsContentReady] = useState(isWeb);
  const browser = useModelBrowser({
    providers,
    selectedProvider,
    selectedModel,
    isLoading,
    profiles,
    serverId,
  });
  const { prepareToOpen, reset } = browser;

  const handleOpenChange = useCallback(
    (open: boolean) => {
      setIsOpen(open);
      if (open) {
        prepareToOpen();
        onOpen?.();
        return;
      }
      reset();
      onClose?.();
    },
    [onClose, onOpen, prepareToOpen, reset],
  );

  const handleSelect = useCallback(
    (provider: string, modelId: string) => {
      onSelect(provider, modelId);
      handleOpenChange(false);
    },
    [handleOpenChange, onSelect],
  );

  useEffect(() => {
    if (isWeb) return () => {};
    if (!isOpen) {
      setIsContentReady(false);
      return () => {};
    }
    const frame = requestAnimationFrame(() => {
      setIsContentReady(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen]);

  const handleTriggerPress = useCallback(() => {
    handleOpenChange(!isOpen);
  }, [handleOpenChange, isOpen]);

  useKeyboardToggle({
    action: toggleAction,
    disabled,
    open: isOpen,
    searchFocused: browser.isSearchFocused,
    onToggle: handleTriggerPress,
  });

  const triggerStyle = useCallback(
    ({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => {
      if (triggerFill) {
        return [
          styles.trigger,
          styles.customTriggerWrapper,
          styles.triggerFill,
          disabled && styles.triggerDisabled,
        ];
      }
      return [
        styles.trigger,
        Boolean(hovered) && styles.triggerHovered,
        (pressed || isOpen) && styles.triggerPressed,
        disabled && styles.triggerDisabled,
        renderTrigger ? styles.customTriggerWrapper : null,
      ];
    },
    [disabled, isOpen, renderTrigger, triggerFill],
  );

  const handleApplyProfile = useCallback(
    (profileId: string) => {
      onApplyProfile?.(profileId);
      handleOpenChange(false);
    },
    [handleOpenChange, onApplyProfile],
  );

  const handleEditProfiles = useCallback(() => {
    handleOpenChange(false);
    onEditProfiles?.();
  }, [handleOpenChange, onEditProfiles]);

  const handleCreateProfile = useCallback(
    (seed: AgentProfileSeed) => {
      handleOpenChange(false);
      onCreateProfile?.(seed);
    },
    [handleOpenChange, onCreateProfile],
  );

  const handleEditProfile = useCallback(
    (profileId: string) => {
      handleOpenChange(false);
      onEditProfile?.(profileId);
    },
    [handleOpenChange, onEditProfile],
  );

  const handleManageProviders = useCallback(() => {
    handleOpenChange(false);
    onManageProviders?.();
  }, [handleOpenChange, onManageProviders]);

  const pendingTargetLabel = resolvePendingTargetLabel(pendingSwitch);

  const selectorBody = isContentReady ? (
    <ModelBrowser
      state={browser}
      onSelect={handleSelect}
      onApplyProfile={handleApplyProfile}
      onEditProfiles={onEditProfiles ? handleEditProfiles : undefined}
      onCreateProfile={onCreateProfile ? handleCreateProfile : undefined}
      onEditProfile={onEditProfile ? handleEditProfile : undefined}
      onRetryProvider={onRetryProvider}
      isRetryingProvider={isRetryingProvider}
      onManageProviders={onManageProviders ? handleManageProviders : undefined}
      hasUninstalledProviders={hasUninstalledProviders}
      pendingSwitch={pendingSwitch}
      banner={banner}
      scrolling={modelBrowserScrolling}
    />
  ) : (
    <View style={styles.sheetLoadingState}>
      <ThemedLoadingSpinner size={ICON_SIZE.sm} uniProps={foregroundMutedMapping} />
      <Text style={styles.sheetLoadingText}>{t("modelSelector.loadingSelector")}</Text>
    </View>
  );

  return (
    <>
      {renderTrigger ? (
        <Pressable
          ref={anchorRef}
          collapsable={false}
          disabled={disabled}
          onPress={handleTriggerPress}
          style={triggerStyle}
          accessibilityRole="button"
          accessibilityLabel={t("modelSelector.selectedModel", {
            model: browser.selectedModelLabel,
          })}
          testID="combined-model-selector"
        >
          {({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) =>
            renderTrigger({
              selectedModelLabel: browser.triggerLabel,
              onPress: handleTriggerPress,
              disabled,
              isOpen,
              hovered: Boolean(hovered),
              pressed,
            })
          }
        </Pressable>
      ) : (
        <DefaultModelSelectorTrigger
          anchorRef={anchorRef}
          disabled={disabled}
          onPress={handleTriggerPress}
          triggerStyle={triggerStyle}
          selectedModelLabel={browser.selectedModelLabel}
          triggerLabel={browser.triggerLabel}
          selectedProvider={selectedProvider}
          serverId={serverId}
          toolbar={toolbar}
          pendingTargetLabel={pendingTargetLabel}
        />
      )}
      <Combobox
        options={EMPTY_COMBOBOX_OPTIONS}
        value=""
        onSelect={noop}
        open={isOpen}
        onOpenChange={handleOpenChange}
        anchorRef={anchorRef}
        desktopPlacement={desktopPlacement}
        desktopMinWidth={desktopMinWidth}
        desktopLockWidth
        desktopFixedHeight={browser.desktopFixedHeight}
        desktopChildrenScrollEnabled={false}
        header={browser.header}
        mobileChildrenScrollEnabled={!browser.isProviderView || !isNative}
        mobileChildrenContentContainerStyle={styles.mobileBrowserContent}
      >
        {selectorBody}
      </Combobox>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  mobileBrowserContent: {
    paddingHorizontal: 0,
  },
  trigger: {
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "transparent",
    gap: theme.spacing[1],
    ...toolbarContentSlot(),
    borderRadius: theme.borderRadius.full,
  },
  triggerHovered: {
    backgroundColor: theme.colors.surface2,
  },
  glyph: {
    width: ICON_SIZE.md,
    height: ICON_SIZE.md,
    flexShrink: 0,
  },
  toolbarGlyph: {
    width: TOOLBAR_GLYPH_SIZES.label,
    height: TOOLBAR_GLYPH_SIZES.label,
    flexShrink: 0,
  },
  triggerPressed: {
    backgroundColor: theme.colors.surface2,
  },
  triggerDisabled: {
    opacity: 0.5,
  },
  triggerText: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  // A custom trigger, such as a form field, owns its own box: none of the toolbar slot applies.
  customTriggerWrapper: {
    paddingHorizontal: 0,
    paddingVertical: 0,
    height: "auto",
  },
  triggerFill: {
    alignSelf: "stretch",
    flexShrink: 0,
    flexDirection: "column",
    alignItems: "stretch",
    backgroundColor: "transparent",
    borderRadius: 0,
  },
  sheetLoadingState: {
    minHeight: 160,
    justifyContent: "center",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  sheetLoadingText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
