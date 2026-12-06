import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import { Brain, Folder, GitBranch, PanelRight, Trash2 } from "lucide-react-native";
import { useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { formatThinkingOptionLabel } from "@/agent-controls/labels";
import { CombinedModelSelector } from "@/components/combined-model-selector";
import { HostStatusDotSlot } from "@/components/hosts/host-picker";
import { useProviderIcon } from "@/components/provider-icons";
import { CadenceEditor } from "@/components/schedules/cadence-editor";
import { Button } from "@/components/ui/button";
import { ComboboxItem } from "@/components/ui/combobox";
import type { ControlSize } from "@/components/ui/control-geometry";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  SelectField,
  SelectFieldTrigger,
  type SelectFieldDisplay,
  type SelectFieldOption,
  type SelectFieldRenderOptionInput,
} from "@/components/ui/select-field";
import { Switch } from "@/components/ui/switch";
import { useIsCompactFormFactor } from "@/constants/layout";
import type {
  ScheduleFormDisplay,
  ScheduleFormModel,
  ScheduleFormState,
} from "@/schedules/schedule-form-model";
import type { useScheduleFormProviderSnapshot } from "@/schedules/use-schedule-form-provider-snapshot";
import { validateCron } from "@/utils/schedule-format";

export interface ScheduleConfigPanelProps {
  model: ScheduleFormModel;
  state: ScheduleFormState;
  providerSnapshot: ReturnType<typeof useScheduleFormProviderSnapshot>;
  isSubmitting: boolean;
  isDeleting?: boolean;
  showDesktopHeader?: boolean;
  onCollapse?: () => void;
  onSubmit: () => void;
  onDiscard: () => void;
  onDelete?: () => void;
}

function ProviderGlyph({
  provider,
  serverId,
}: {
  provider: string | null;
  serverId: string | null;
}): ReactElement | null {
  const Icon = useProviderIcon(provider ?? "", serverId ?? "");
  if (!provider) {
    return null;
  }
  return <Icon size={14} color={styles.iconMuted.color} />;
}

function HostOptionItem({
  option,
  selected,
  active,
  onPress,
}: SelectFieldRenderOptionInput<string>): ReactElement {
  const leadingSlot = useMemo(() => <HostStatusDotSlot serverId={option.value} />, [option.value]);
  return (
    <ComboboxItem
      label={option.label}
      selected={selected}
      active={active}
      onPress={onPress}
      leadingSlot={leadingSlot}
      testID={option.testID}
    />
  );
}

function ProjectOptionItem({
  option,
  selected,
  active,
  onPress,
}: SelectFieldRenderOptionInput<string>): ReactElement {
  const leadingSlot = useMemo(() => <Folder size={14} color={styles.iconMuted.color} />, []);
  return (
    <ComboboxItem
      label={option.label}
      selected={selected}
      active={active}
      onPress={onPress}
      leadingSlot={leadingSlot}
      testID={option.testID}
    />
  );
}

function ThinkingOptionItem({
  option,
  selected,
  active,
  onPress,
}: SelectFieldRenderOptionInput<string>): ReactElement {
  const leadingSlot = useMemo(() => <Brain size={14} color={styles.iconMuted.color} />, []);
  return (
    <ComboboxItem
      label={option.label}
      selected={selected}
      active={active}
      onPress={onPress}
      leadingSlot={leadingSlot}
      testID={option.testID}
    />
  );
}

function resolveSubmitButtonLabel(input: {
  mode: "create" | "edit";
  isSubmitting: boolean;
  t: (key: string) => string;
}): string {
  if (input.mode === "edit") {
    return input.isSubmitting
      ? input.t("scheduleWorkbench.actions.savingChanges")
      : input.t("scheduleWorkbench.actions.saveChanges");
  }
  return input.isSubmitting
    ? input.t("scheduleWorkbench.actions.creatingPlan")
    : input.t("scheduleWorkbench.actions.createPlan");
}

function ScheduleConfigTargetFields({
  model,
  state,
  providerSnapshot,
  controlSize,
}: {
  model: ScheduleFormModel;
  state: ScheduleFormState;
  providerSnapshot: ReturnType<typeof useScheduleFormProviderSnapshot>;
  controlSize: ControlSize;
}): ReactElement {
  const { t } = useTranslation();

  const hostOptions = useMemo<SelectFieldOption<string>[]>(
    () =>
      state.hosts.map((host) => ({
        id: host.serverId,
        value: host.serverId,
        label: host.label,
        testID: `schedule-host-option-${host.serverId}`,
      })),
    [state.hosts],
  );

  const selectedHost = state.hosts.find((host) => host.serverId === state.selectedServerId) ?? null;
  const selectedHostDisplay = useMemo<SelectFieldDisplay | null>(() => {
    if (selectedHost) {
      return { label: selectedHost.label };
    }
    if (state.selectedServerId) {
      return { label: state.selectedServerId };
    }
    return null;
  }, [selectedHost, state.selectedServerId]);

  const modeOptions = useMemo<SelectFieldOption<string>[]>(
    () =>
      state.modeOptions.map((option) => ({
        id: option.id,
        value: option.id,
        label: option.label,
      })),
    [state.modeOptions],
  );

  const thinkingOptions = useMemo<SelectFieldOption<string>[]>(
    () =>
      state.availableThinkingOptions.map((option) => ({
        id: option.id,
        value: option.id,
        label: formatThinkingOptionLabel(option),
        testID: `schedule-thinking-option-${option.id}`,
      })),
    [state.availableThinkingOptions],
  );

  const isolationOptions = useMemo(
    () => [
      {
        value: "local" as const,
        label: t("scheduleWorkbench.config.isolationLocal"),
        testID: "schedule-isolation-local",
      },
      {
        value: "worktree" as const,
        label: t("scheduleWorkbench.config.isolationWorktree"),
        testID: "schedule-isolation-worktree",
      },
    ],
    [t],
  );

  const handleSelectHost = useCallback(
    (nextServerId: string) => model.setHost(nextServerId),
    [model],
  );
  const handleSelectProject = useCallback(
    (optionId: string, display: ScheduleFormDisplay) => model.setProject(optionId, display),
    [model],
  );
  const handleSelectModel = useCallback(
    (provider: AgentProvider, modelId: string) => model.setModel(provider, modelId),
    [model],
  );
  const handleReuseSessionChange = useCallback(
    (checked: boolean) => model.setExecutionMode(checked ? "reuse-session" : "new-session"),
    [model],
  );
  const handleSelectMode = useCallback((modeId: string) => model.setSessionMode(modeId), [model]);
  const handleSelectThinking = useCallback(
    (thinkingOptionId: string) => model.setThinking(thinkingOptionId),
    [model],
  );
  const handleModelOpen = useCallback(() => {
    providerSnapshot.refetchIfStale(state.selectedProvider);
  }, [providerSnapshot, state.selectedProvider]);
  const handleRetryProvider = useCallback(
    (provider: AgentProvider) => {
      void providerSnapshot.refresh([provider]);
    },
    [providerSnapshot],
  );

  const renderHostOption = useCallback(
    (input: SelectFieldRenderOptionInput<string>) => <HostOptionItem {...input} />,
    [],
  );
  const renderProjectOption = useCallback(
    (input: SelectFieldRenderOptionInput<string>) => <ProjectOptionItem {...input} />,
    [],
  );
  const renderThinkingOption = useCallback(
    (input: SelectFieldRenderOptionInput<string>) => <ThinkingOptionItem {...input} />,
    [],
  );

  const modelTriggerLeading = useMemo(
    () => <ProviderGlyph provider={state.selectedProvider} serverId={state.selectedServerId} />,
    [state.selectedProvider, state.selectedServerId],
  );

  const renderModelTrigger = useCallback(
    ({
      selectedModelLabel,
      disabled,
      isOpen,
      hovered,
      pressed,
    }: {
      selectedModelLabel: string;
      onPress: () => void;
      disabled: boolean;
      isOpen: boolean;
      hovered: boolean;
      pressed: boolean;
    }): ReactNode => {
      const displayLabel = state.selectedModelDisplay?.label ?? selectedModelLabel;
      return (
        <SelectFieldTrigger
          label={displayLabel}
          isPlaceholder={!state.selectedModel}
          placeholder={displayLabel}
          leading={modelTriggerLeading}
          disabled={disabled}
          active={hovered || pressed || isOpen}
          size={controlSize}
          testID="schedule-model-trigger"
        />
      );
    },
    [controlSize, modelTriggerLeading, state.selectedModel, state.selectedModelDisplay],
  );

  return (
    <>
      {state.mode === "edit" || state.hosts.length > 1 ? (
        <SelectField
          label={t("scheduleWorkbench.config.hostLabel")}
          value={state.selectedServerId}
          selectedDisplay={selectedHostDisplay}
          options={hostOptions}
          onChange={handleSelectHost}
          placeholder={t("scheduleWorkbench.config.hostLabel")}
          emptyText="No hosts found"
          disabled={state.mode === "edit"}
          searchable={false}
          title={t("scheduleWorkbench.config.hostLabel")}
          size={controlSize}
          triggerTestID="schedule-host-trigger"
          renderOption={renderHostOption}
        />
      ) : null}

      {state.disclosure.showProjectField ? (
        <SelectField
          label={t("scheduleWorkbench.config.projectLabel")}
          value={state.selectedProjectOptionId || null}
          selectedDisplay={state.projectDisplay}
          options={state.projectOptions}
          onChange={handleSelectProject}
          placeholder={t("scheduleWorkbench.config.projectPlaceholder")}
          emptyText="No projects found"
          disabled={!state.selectedServerId}
          searchable
          searchPlaceholder="Search projects..."
          title={t("scheduleWorkbench.config.projectLabel")}
          size={controlSize}
          triggerTestID="schedule-project-trigger"
          renderOption={renderProjectOption}
        />
      ) : null}

      {state.disclosure.showModelField ? (
        <Field label={t("scheduleWorkbench.config.modelLabel")}>
          <CombinedModelSelector
            providers={state.modelSelectorProviders}
            selectedProvider={state.selectedProvider ?? ""}
            selectedModel={state.selectedModel}
            onSelect={handleSelectModel}
            isLoading={providerSnapshot.isLoading || providerSnapshot.isFetching}
            renderTrigger={renderModelTrigger}
            triggerFill
            serverId={state.selectedServerId ?? ""}
            disabled={!state.selectedServerId}
            onOpen={handleModelOpen}
            onRetryProvider={handleRetryProvider}
            isRetryingProvider={providerSnapshot.isRefreshing}
          />
        </Field>
      ) : null}

      {state.disclosure.showThinkingField ? (
        <SelectField
          label={t("scheduleWorkbench.config.thinkingLabel")}
          value={state.selectedThinkingOptionId || null}
          selectedDisplay={state.selectedThinkingDisplay}
          options={thinkingOptions}
          onChange={handleSelectThinking}
          placeholder={t("scheduleWorkbench.config.thinkingLabel")}
          emptyText="No thinking options found"
          searchable={thinkingOptions.length > 6}
          title={t("scheduleWorkbench.config.thinkingLabel")}
          size={controlSize}
          triggerTestID="schedule-thinking-trigger"
          renderOption={renderThinkingOption}
        />
      ) : null}

      {state.disclosure.showModeField ? (
        <SelectField
          label={t("scheduleWorkbench.config.modeLabel")}
          value={state.selectedMode || null}
          selectedDisplay={state.selectedModeDisplay}
          options={modeOptions}
          onChange={handleSelectMode}
          placeholder="Default mode"
          emptyText="No modes found"
          disabled={modeOptions.length === 0}
          searchable={modeOptions.length > 6}
          title={t("scheduleWorkbench.config.modeLabel")}
          size={controlSize}
          triggerTestID="schedule-mode-trigger"
        />
      ) : null}

      {state.disclosure.showIsolationField ? (
        <Field label={t("scheduleWorkbench.config.isolationLabel")}>
          <View style={styles.isolationRow}>
            <GitBranch size={14} color={styles.iconMuted.color} />
            <SegmentedControl
              value={state.effectiveIsolation}
              onValueChange={model.setIsolation}
              options={isolationOptions}
              size={controlSize}
              testID="schedule-isolation-control"
            />
          </View>
        </Field>
      ) : null}

      {state.disclosure.showArchiveOnFinishField && state.effectiveIsolation === "local" ? (
        <View style={styles.switchCard}>
          <View style={styles.switchCopy}>
            <Text style={styles.switchLabel}>
              {t("scheduleWorkbench.config.reuseSessionLabel")}
            </Text>
            <Text style={styles.switchHint}>{t("scheduleWorkbench.config.reuseSessionHint")}</Text>
          </View>
          <Switch
            value={state.executionMode === "reuse-session"}
            onValueChange={handleReuseSessionChange}
            accessibilityLabel={t("scheduleWorkbench.config.reuseSessionLabel")}
            testID="schedule-reuse-session-switch"
          />
        </View>
      ) : null}

      {state.disclosure.showArchiveOnFinishField && state.submitExecutionMode === "new-session" ? (
        <View style={styles.switchCard}>
          <View style={styles.switchCopy}>
            <Text style={styles.switchLabel}>
              {t("scheduleWorkbench.config.archiveOnFinishLabel")}
            </Text>
            <Text style={styles.switchHint}>
              {t("scheduleWorkbench.config.archiveOnFinishHint")}
            </Text>
          </View>
          <Switch
            value={state.archiveOnFinish}
            onValueChange={model.setArchiveOnFinish}
            accessibilityLabel={t("scheduleWorkbench.config.archiveOnFinishLabel")}
            testID="schedule-archive-on-finish-switch"
          />
        </View>
      ) : null}
    </>
  );
}

function ScheduleConfigDangerSection({
  controlSize,
  isDeleting,
  isSubmitting,
  onDelete,
}: {
  controlSize: ControlSize;
  isDeleting: boolean;
  isSubmitting: boolean;
  onDelete: () => void;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={styles.dangerSection}>
      <Text style={styles.dangerTitle}>{t("scheduleWorkbench.config.dangerZoneTitle")}</Text>
      <Button
        variant="outline"
        size={controlSize}
        leftIcon={Trash2}
        onPress={onDelete}
        loading={isDeleting}
        disabled={isDeleting || isSubmitting}
        testID="schedule-config-delete"
      >
        {isDeleting
          ? t("scheduleWorkbench.actions.deleting")
          : t("scheduleWorkbench.actions.delete")}
      </Button>
    </View>
  );
}

function ScheduleConfigHeader({
  title,
  onCollapse,
}: {
  title: string;
  onCollapse?: () => void;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={styles.header}>
      <Text style={styles.headerTitle} numberOfLines={1}>
        {title}
      </Text>
      {onCollapse ? (
        <Button
          variant="ghost"
          size="sm"
          leftIcon={PanelRight}
          onPress={onCollapse}
          accessibilityLabel={t("scheduleWorkbench.actions.hideConfig")}
          testID="schedule-config-collapse"
        >
          {t("scheduleWorkbench.actions.hideConfig")}
        </Button>
      ) : null}
    </View>
  );
}

export function ScheduleConfigPanel({
  model,
  state,
  providerSnapshot,
  isSubmitting,
  isDeleting = false,
  showDesktopHeader = false,
  onCollapse,
  onSubmit,
  onDiscard,
  onDelete,
}: ScheduleConfigPanelProps): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const controlSize: ControlSize = isCompact ? "md" : "sm";

  const cadenceError =
    state.cadence.type === "cron" ? validateCron(state.cadence.expression) : null;
  const canSubmit =
    state.canSubmit &&
    cadenceError === null &&
    !isSubmitting &&
    (state.mode === "create" || state.isDirty);

  const title =
    state.mode === "create"
      ? t("scheduleWorkbench.config.createTitle")
      : t("scheduleWorkbench.config.editTitle");

  const submitLabel = resolveSubmitButtonLabel({ mode: state.mode, isSubmitting, t });
  const discardLabel =
    state.mode === "create"
      ? t("scheduleWorkbench.actions.cancel")
      : t("scheduleWorkbench.actions.discard");
  const discardDisabled = isSubmitting || (state.mode === "edit" && !state.isDirty);

  return (
    <View style={styles.container} testID="schedule-config-panel">
      {showDesktopHeader ? <ScheduleConfigHeader title={title} onCollapse={onCollapse} /> : null}

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <Field label={t("scheduleWorkbench.config.nameLabel")}>
          <FormTextInput
            size={controlSize}
            testID="schedule-name-input"
            accessibilityLabel={t("scheduleWorkbench.config.nameLabel")}
            initialValue={state.name}
            onChangeText={model.setName}
            placeholder={t("scheduleWorkbench.config.namePlaceholder")}
            autoCapitalize="none"
            autoCorrect={false}
          />
        </Field>

        <Field label={t("scheduleWorkbench.config.promptLabel")}>
          <FormTextInput
            size={controlSize}
            testID="schedule-prompt-input"
            accessibilityLabel={t("scheduleWorkbench.config.promptLabel")}
            initialValue={state.prompt}
            onChangeText={model.setPrompt}
            placeholder={t("scheduleWorkbench.config.promptPlaceholder")}
            style={styles.multilineInput}
            multiline
            numberOfLines={4}
            textAlignVertical="top"
          />
        </Field>

        <ScheduleConfigTargetFields
          model={model}
          state={state}
          providerSnapshot={providerSnapshot}
          controlSize={controlSize}
        />

        <CadenceEditor
          value={state.cadence}
          onChange={model.setCadence}
          error={cadenceError ?? undefined}
          size={controlSize}
          showTimezone
          timezoneLabel={t("scheduleWorkbench.config.timezoneLabel")}
          timezonePlaceholder={t("scheduleWorkbench.config.timezonePlaceholder")}
        />

        <Field label={t("scheduleWorkbench.config.maxRunsLabel")}>
          <FormTextInput
            size={controlSize}
            testID="schedule-max-runs-input"
            accessibilityLabel={t("scheduleWorkbench.config.maxRunsLabel")}
            initialValue={state.maxRuns}
            onChangeText={model.setMaxRuns}
            placeholder={t("scheduleWorkbench.config.maxRunsPlaceholder")}
            keyboardType="number-pad"
          />
        </Field>

        <Field
          label={t("scheduleWorkbench.config.expiresAtLabel")}
          error={state.expiresAtError ? t("scheduleWorkbench.config.expiresAtInvalid") : undefined}
        >
          <FormTextInput
            size={controlSize}
            testID="schedule-expires-at-input"
            accessibilityLabel={t("scheduleWorkbench.config.expiresAtLabel")}
            initialValue={state.expiresAt}
            onChangeText={model.setExpiresAt}
            placeholder={t("scheduleWorkbench.config.expiresAtPlaceholder")}
            autoCapitalize="none"
            autoCorrect={false}
          />
        </Field>

        {state.submitError ? (
          <Text style={styles.submitError} testID="schedule-config-submit-error">
            {state.submitError}
          </Text>
        ) : null}

        {state.mode === "edit" && onDelete ? (
          <ScheduleConfigDangerSection
            controlSize={controlSize}
            isDeleting={isDeleting}
            isSubmitting={isSubmitting}
            onDelete={onDelete}
          />
        ) : null}
      </ScrollView>

      <View style={styles.footer}>
        <Button
          variant="secondary"
          size={controlSize}
          onPress={onDiscard}
          disabled={discardDisabled}
          testID="schedule-config-discard"
        >
          {discardLabel}
        </Button>
        <Button
          variant="default"
          size={controlSize}
          onPress={onSubmit}
          disabled={!canSubmit}
          loading={isSubmitting}
          testID="schedule-form-submit"
        >
          {submitLabel}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  headerTitle: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    flexGrow: 1,
    padding: theme.spacing[4],
    gap: theme.spacing[4],
  },
  multilineInput: {
    minHeight: 88,
    paddingTop: theme.spacing[2],
  },
  isolationRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  switchCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[3],
  },
  switchCopy: {
    flex: 1,
    gap: theme.spacing[1],
  },
  switchLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  switchHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  submitError: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
  },
  dangerSection: {
    marginTop: theme.spacing[2],
    paddingTop: theme.spacing[3],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
    gap: theme.spacing[2],
    alignItems: "flex-start",
  },
  dangerTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  iconMuted: {
    color: theme.colors.foregroundMuted,
  },
}));
