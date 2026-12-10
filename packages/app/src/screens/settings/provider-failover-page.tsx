import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type {
  ProviderFailoverCircuitEntry,
  ProviderFailoverCircuitState,
  ProviderFailoverManualOverrideScope,
  ProviderFailoverManualOverrideStatus,
  ProviderFailoverTarget,
} from "@getpaseo/protocol/provider-failover";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { AppearanceText as Text } from "@/appearance/text";
import { useAgentProfiles } from "@/agent-profiles";
import { CombinedModelSelector } from "@/components/combined-model-selector";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SelectField, type SelectFieldOption } from "@/components/ui/select-field";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { buildProviderFailoverConfigPatch, daemonConfigQueryKey } from "@/data/daemon-config";
import { useProviderFailoverStatus } from "@/data/provider-failover";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import {
  buildSelectableProviderSelectorProviders,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";
import { settingsStyles } from "@/styles/settings";
import {
  addFailoverRule,
  addFailoverTarget,
  createProviderFailoverDraft,
  formatFailoverTargetLabel,
  moveFailoverRule,
  moveFailoverTarget,
  removeFailoverRule,
  removeFailoverTarget,
  restoreProviderFailoverDefaults,
  selectFailoverModelTarget,
  updateFailoverRule,
  updateFailoverTarget,
  validateProviderFailoverDraft,
  type FieldValidationCode,
  type ProviderFailoverFormDraft,
  type ProviderFailoverRuleDraft,
  type ProviderFailoverTargetDraft,
  type ProviderLabelLookup,
  type RuleValidationError,
  type ThresholdFieldKey,
} from "./provider-failover-form";

type TargetKind = "profile" | "model";
type DraftUpdater = (
  updater: (prev: ProviderFailoverFormDraft) => ProviderFailoverFormDraft,
) => void;
type SnapshotEntries = ReturnType<typeof useProvidersSnapshot>["entries"];

const THRESHOLD_ROWS: readonly (readonly [ThresholdFieldKey, string, string])[] = [
  [
    "windowMinutes",
    "providerFailover.thresholds.windowMinutes",
    "providerFailover.thresholds.windowMinutesHint",
  ],
  [
    "tripThreshold",
    "providerFailover.thresholds.tripThreshold",
    "providerFailover.thresholds.tripThresholdHint",
  ],
  [
    "providerTripThreshold",
    "providerFailover.thresholds.providerTripThreshold",
    "providerFailover.thresholds.providerTripThresholdHint",
  ],
  [
    "cooldownMinutes",
    "providerFailover.thresholds.cooldownMinutes",
    "providerFailover.thresholds.cooldownMinutesHint",
  ],
  [
    "maxCooldownMinutes",
    "providerFailover.thresholds.maxCooldownMinutes",
    "providerFailover.thresholds.maxCooldownMinutesHint",
  ],
  [
    "heavyRetryCount",
    "providerFailover.thresholds.heavyRetryCount",
    "providerFailover.thresholds.heavyRetryCountHint",
  ],
  [
    "heavyRetryDurationSeconds",
    "providerFailover.thresholds.heavyRetryDurationSeconds",
    "providerFailover.thresholds.heavyRetryDurationSecondsHint",
  ],
];

function circuitBadgeVariant(state: ProviderFailoverCircuitState): StatusBadgeVariant {
  switch (state) {
    case "CLOSED":
      return "success";
    case "HALF_OPEN":
    case "MANUAL_OVERRIDE":
      return "warning";
    case "OPEN":
      return "error";
  }
}

function formatFieldError(
  t: ReturnType<typeof useTranslation>["t"],
  error: FieldValidationCode | undefined,
): string | null {
  if (!error) return null;
  switch (error.code) {
    case "integerRequired":
      return t("providerFailover.validation.integerRequired");
    case "outOfRange":
      return t("providerFailover.validation.outOfRange", {
        min: error.min,
        max: error.max,
      });
    case "maxCooldownBelowCooldown":
      return t("providerFailover.validation.maxCooldownBelowCooldown");
  }
}

function formatCircuitSource(entry: ProviderFailoverCircuitEntry): string {
  const parts = [entry.provider];
  if (entry.model) parts.push(entry.model);
  if (entry.serviceTier) parts.push(entry.serviceTier);
  return parts.join(" · ");
}

function mapProviderLabels(entries: SnapshotEntries | undefined): ProviderLabelLookup[] {
  return (entries ?? []).map((entry) => ({
    provider: entry.provider,
    label: entry.label,
    models: entry.models?.map((m) => ({ id: m.id, label: m.label })),
  }));
}

function resolveManualStatusBadge(
  t: ReturnType<typeof useTranslation>["t"],
  isManualEnabled: boolean,
  isManualActive: boolean,
): { label: string; variant: StatusBadgeVariant } {
  if (isManualActive) {
    return { label: t("providerFailover.manualOverride.statusActive"), variant: "warning" };
  }
  if (isManualEnabled) {
    return { label: t("providerFailover.manualOverride.statusInvalid"), variant: "error" };
  }
  return { label: t("providerFailover.manualOverride.statusInactive"), variant: "muted" };
}

interface ManualOverrideSectionProps {
  serverId: string;
  liveManualOverride: ProviderFailoverManualOverrideStatus | null;
  profiles: readonly AgentProfile[] | null;
  profileOptions: SelectFieldOption<string>[];
  selectorProviders: ProviderSelectorProvider[];
  providerLabels: readonly ProviderLabelLookup[];
  isSnapshotLoading: boolean;
  isSnapshotRefreshing: boolean;
  isMutating: boolean;
  canManageDaemon: boolean;
  manualTargetKind: TargetKind;
  manualProfileId: string;
  manualProvider: string;
  manualModel: string;
  manualScope: ProviderFailoverManualOverrideScope;
  onChangeTargetKind: (kind: TargetKind) => void;
  onChangeProfileId: (id: string) => void;
  onChangeModel: (provider: AgentProvider, model: string) => void;
  onChangeScope: (scope: ProviderFailoverManualOverrideScope) => void;
  onSelectorOpen: () => void;
  onRetryProvider: (provider: AgentProvider) => void;
  onApply: () => void;
  onCancel: () => void;
}

const noop = () => {};

function ManualOverrideSection({
  serverId,
  liveManualOverride,
  profiles,
  profileOptions,
  selectorProviders,
  providerLabels,
  isSnapshotLoading,
  isSnapshotRefreshing,
  isMutating,
  canManageDaemon,
  manualTargetKind,
  manualProfileId,
  manualProvider,
  manualModel,
  manualScope,
  onChangeTargetKind,
  onChangeProfileId,
  onChangeModel,
  onChangeScope,
  onSelectorOpen,
  onRetryProvider,
  onApply,
  onCancel,
}: ManualOverrideSectionProps) {
  const { t } = useTranslation();
  const isManualEnabled = liveManualOverride?.enabled === true;
  const isManualActive = liveManualOverride?.active === true;
  const isInvalidTarget = isManualEnabled && !isManualActive;
  const badge = resolveManualStatusBadge(t, isManualEnabled, isManualActive);
  const activeTargetLabel = formatFailoverTargetLabel(
    liveManualOverride?.target,
    profiles,
    providerLabels,
  );
  const activeScopeLabel =
    liveManualOverride?.scope === "all"
      ? t("providerFailover.manualOverride.scopeAll")
      : t("providerFailover.manualOverride.scopeMainControl");

  const targetKindOptions = useMemo(
    () => [
      {
        value: "profile" as const,
        label: t("providerFailover.manualOverride.targetKindProfile"),
      },
      {
        value: "model" as const,
        label: t("providerFailover.manualOverride.targetKindModel"),
      },
    ],
    [t],
  );

  const scopeOptions = useMemo(
    () => [
      {
        value: "main_control_dispatches" as const,
        label: t("providerFailover.manualOverride.scopeMainControl"),
      },
      {
        value: "all" as const,
        label: t("providerFailover.manualOverride.scopeAll"),
      },
    ],
    [t],
  );

  const selectedProfileDisplay = useMemo(() => {
    const match = profileOptions.find((option) => option.value === manualProfileId);
    return match ? { label: match.label, description: match.description } : null;
  }, [manualProfileId, profileOptions]);

  const controlsDisabled = !canManageDaemon || isMutating;

  return (
    <SettingsSection
      title={t("providerFailover.manualOverride.title")}
      info={t("providerFailover.manualOverride.description")}
      testID="provider-failover-manual-section"
    >
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>
              {t("providerFailover.manualOverride.title")}
            </Text>
            {isManualActive ? (
              <Text style={settingsStyles.rowHint} testID="provider-failover-manual-summary">
                {t("providerFailover.manualOverride.currentTarget", {
                  target: activeTargetLabel,
                })}{" "}
                ·{" "}
                {t("providerFailover.manualOverride.currentScope", {
                  scope: activeScopeLabel,
                })}
              </Text>
            ) : null}
            {isInvalidTarget ? (
              <Text style={settingsStyles.rowError} testID="provider-failover-manual-invalid">
                {t("providerFailover.manualOverride.invalidTargetHint")}
              </Text>
            ) : null}
            {!isManualEnabled ? (
              <Text style={settingsStyles.rowHint}>
                {t("providerFailover.manualOverride.description")}
              </Text>
            ) : null}
          </View>
          <StatusBadge label={badge.label} variant={badge.variant} />
        </View>

        <View style={[styles.wrappingRow, settingsStyles.rowBorder]}>
          <View style={styles.wrappingRowLabel}>
            <Text style={settingsStyles.rowTitle}>
              {t("providerFailover.manualOverride.targetKindLabel")}
            </Text>
          </View>
          <SegmentedControl
            options={targetKindOptions}
            value={manualTargetKind}
            onValueChange={canManageDaemon ? onChangeTargetKind : noop}
            testID="provider-failover-manual-target-kind"
          />
        </View>

        <View style={[styles.stackedRow, settingsStyles.rowBorder]}>
          {manualTargetKind === "profile" ? (
            <SelectField
              label={t("providerFailover.manualOverride.profileLabel")}
              value={manualProfileId || null}
              selectedDisplay={selectedProfileDisplay}
              options={profileOptions}
              onChange={onChangeProfileId}
              disabled={!canManageDaemon}
              placeholder={t("providerFailover.manualOverride.profilePlaceholder")}
              emptyText={t("providerFailover.manualOverride.profileEmpty")}
              triggerTestID="provider-failover-manual-profile-select"
            />
          ) : (
            <Field label={t("providerFailover.manualOverride.modelLabel")}>
              <CombinedModelSelector
                providers={selectorProviders}
                selectedProvider={manualProvider}
                selectedModel={manualModel}
                onSelect={onChangeModel}
                disabled={!canManageDaemon}
                isLoading={isSnapshotLoading}
                onOpen={onSelectorOpen}
                onRetryProvider={onRetryProvider}
                isRetryingProvider={isSnapshotRefreshing}
                serverId={serverId}
                desktopPlacement="bottom-start"
                desktopMinWidth={340}
              />
            </Field>
          )}
        </View>

        <View style={[styles.wrappingRow, settingsStyles.rowBorder]}>
          <View style={styles.wrappingRowLabel}>
            <Text style={settingsStyles.rowTitle}>
              {t("providerFailover.manualOverride.scopeLabel")}
            </Text>
          </View>
          <SegmentedControl
            options={scopeOptions}
            value={manualScope}
            onValueChange={canManageDaemon ? onChangeScope : noop}
            testID="provider-failover-manual-scope"
          />
        </View>

        <View style={[styles.actionsRow, settingsStyles.rowBorder]}>
          <Button
            variant="default"
            onPress={onApply}
            disabled={controlsDisabled}
            testID="provider-failover-manual-apply"
          >
            {isManualEnabled
              ? t("providerFailover.manualOverride.updateAction")
              : t("providerFailover.manualOverride.enableAction")}
          </Button>
          {isManualEnabled ? (
            <Button
              variant="outline"
              onPress={onCancel}
              disabled={controlsDisabled}
              testID="provider-failover-manual-cancel"
            >
              {t("providerFailover.manualOverride.cancelAction")}
            </Button>
          ) : null}
        </View>
      </View>
    </SettingsSection>
  );
}

interface ThresholdInputCellProps {
  fieldKey: ThresholdFieldKey;
  labelKey: string;
  hintKey: string;
  value: string;
  resetKey: string;
  disabled: boolean;
  error: FieldValidationCode | undefined;
  onChange: (key: ThresholdFieldKey, value: string) => void;
}

function ThresholdInputCell({
  fieldKey,
  labelKey,
  hintKey,
  value,
  resetKey,
  disabled,
  error,
  onChange,
}: ThresholdInputCellProps) {
  const { t } = useTranslation();
  const handleChangeText = useCallback(
    (next: string) => onChange(fieldKey, next),
    [fieldKey, onChange],
  );
  return (
    <View style={styles.thresholdCell}>
      <Field
        label={t(labelKey)}
        hint={t(hintKey)}
        error={formatFieldError(t, error)}
        testID={`provider-failover-field-${fieldKey}`}
      >
        <FormTextInput
          initialValue={value}
          resetKey={resetKey}
          editable={!disabled}
          onChangeText={handleChangeText}
          keyboardType="numeric"
          testID={`provider-failover-input-${fieldKey}`}
        />
      </Field>
    </View>
  );
}

interface AutoThresholdsSectionProps {
  draft: ProviderFailoverFormDraft;
  resetKey: string;
  disabled: boolean;
  fieldErrors: Partial<Record<ThresholdFieldKey, FieldValidationCode>>;
  onToggleEnabled: (next: boolean) => void;
  onToggleApplyToIdle: (next: boolean) => void;
  onChangeThreshold: (key: ThresholdFieldKey, value: string) => void;
}

function AutoThresholdsSection({
  draft,
  resetKey,
  disabled,
  fieldErrors,
  onToggleEnabled,
  onToggleApplyToIdle,
  onChangeThreshold,
}: AutoThresholdsSectionProps) {
  const { t } = useTranslation();
  return (
    <SettingsSection
      title={t("providerFailover.auto.title")}
      info={t("providerFailover.description")}
      testID="provider-failover-auto-section"
    >
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>{t("providerFailover.auto.enabledLabel")}</Text>
            <Text style={settingsStyles.rowHint}>{t("providerFailover.auto.enabledHint")}</Text>
          </View>
          <Switch
            value={draft.enabled}
            onValueChange={onToggleEnabled}
            disabled={disabled}
            accessibilityLabel={t("providerFailover.auto.enabledLabel")}
            testID="provider-failover-enabled-switch"
          />
        </View>

        <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>
              {t("providerFailover.auto.applyToIdleLabel")}
            </Text>
            <Text style={settingsStyles.rowHint}>{t("providerFailover.auto.applyToIdleHint")}</Text>
          </View>
          <Switch
            value={draft.applyToIdleSessions}
            onValueChange={onToggleApplyToIdle}
            disabled={disabled}
            accessibilityLabel={t("providerFailover.auto.applyToIdleLabel")}
            testID="provider-failover-idle-switch"
          />
        </View>

        <View style={[styles.thresholdsGrid, settingsStyles.rowBorder]}>
          {THRESHOLD_ROWS.map(([fieldKey, labelKey, hintKey]) => (
            <ThresholdInputCell
              key={fieldKey}
              fieldKey={fieldKey}
              labelKey={labelKey}
              hintKey={hintKey}
              value={draft[fieldKey]}
              resetKey={resetKey}
              disabled={disabled}
              error={fieldErrors[fieldKey]}
              onChange={onChangeThreshold}
            />
          ))}
        </View>
      </View>
    </SettingsSection>
  );
}

interface FallbackTargetRowProps {
  serverId: string;
  ruleId: string;
  ruleIndex: number;
  target: ProviderFailoverTargetDraft;
  targetIndex: number;
  targetCount: number;
  disabled: boolean;
  profileOptions: SelectFieldOption<string>[];
  snapshotEntries: SnapshotEntries;
  isSnapshotLoading: boolean;
  isSnapshotRefreshing: boolean;
  onRefetchProvider: (provider?: string) => void;
  onRetryProvider: (provider: AgentProvider) => void;
  updateDraft: DraftUpdater;
}

function FallbackTargetRow({
  serverId,
  ruleId,
  ruleIndex,
  target,
  targetIndex,
  targetCount,
  disabled,
  profileOptions,
  snapshotEntries,
  isSnapshotLoading,
  isSnapshotRefreshing,
  onRefetchProvider,
  onRetryProvider,
  updateDraft,
}: FallbackTargetRowProps) {
  const { t } = useTranslation();

  const selectedProfileDisplay = useMemo(() => {
    if (target.kind !== "profile") return null;
    const match = profileOptions.find((option) => option.value === target.profileId);
    return match ? { label: match.label, description: match.description } : null;
  }, [profileOptions, target]);

  const targetProviderId = target.kind === "model" ? target.provider || null : null;
  const targetSelectorProviders = useMemo(
    () =>
      buildSelectableProviderSelectorProviders(snapshotEntries, {
        selectedProvider: targetProviderId,
      }),
    [snapshotEntries, targetProviderId],
  );

  const handleSelectorOpen = useCallback(() => {
    onRefetchProvider(targetProviderId ?? undefined);
  }, [onRefetchProvider, targetProviderId]);

  const handleProfileChange = useCallback(
    (nextProfileId: string) => {
      updateDraft((prev) =>
        updateFailoverTarget(prev, ruleId, target.key, () => ({
          key: target.key,
          kind: "profile",
          profileId: nextProfileId,
        })),
      );
    },
    [ruleId, target.key, updateDraft],
  );

  const handleModelChange = useCallback(
    (nextProvider: AgentProvider, nextModel: string) => {
      updateDraft((prev) =>
        updateFailoverTarget(prev, ruleId, target.key, (current) =>
          selectFailoverModelTarget(current, nextProvider, nextModel),
        ),
      );
    },
    [ruleId, target.key, updateDraft],
  );

  const handleMoveUp = useCallback(() => {
    updateDraft((prev) => moveFailoverTarget(prev, ruleId, target.key, "up"));
  }, [ruleId, target.key, updateDraft]);

  const handleMoveDown = useCallback(() => {
    updateDraft((prev) => moveFailoverTarget(prev, ruleId, target.key, "down"));
  }, [ruleId, target.key, updateDraft]);

  const handleRemove = useCallback(() => {
    updateDraft((prev) => removeFailoverTarget(prev, ruleId, target.key));
  }, [ruleId, target.key, updateDraft]);

  return (
    <View
      style={styles.targetRow}
      testID={`provider-failover-rule-${ruleIndex}-target-${targetIndex}`}
    >
      <View style={styles.targetEditor}>
        {target.kind === "profile" ? (
          <SelectField
            label={`${targetIndex + 1}. ${t("providerFailover.rules.targetKindProfile")}`}
            value={target.profileId || null}
            selectedDisplay={selectedProfileDisplay}
            options={profileOptions}
            onChange={handleProfileChange}
            disabled={disabled}
            placeholder={t("providerFailover.manualOverride.profilePlaceholder")}
            emptyText={t("providerFailover.manualOverride.profileEmpty")}
            triggerTestID={`provider-failover-rule-${ruleIndex}-target-${targetIndex}-profile`}
          />
        ) : (
          <Field label={`${targetIndex + 1}. ${t("providerFailover.rules.targetKindModel")}`}>
            <CombinedModelSelector
              providers={targetSelectorProviders}
              selectedProvider={target.provider}
              selectedModel={target.model}
              onSelect={handleModelChange}
              disabled={disabled}
              isLoading={isSnapshotLoading}
              onOpen={handleSelectorOpen}
              onRetryProvider={onRetryProvider}
              isRetryingProvider={isSnapshotRefreshing}
              serverId={serverId}
              desktopPlacement="bottom-start"
              desktopMinWidth={340}
            />
          </Field>
        )}
      </View>
      <View style={styles.inlineActions}>
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || targetIndex === 0}
          onPress={handleMoveUp}
          testID={`provider-failover-rule-${ruleIndex}-target-${targetIndex}-up`}
        >
          {t("providerFailover.rules.moveUp")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || targetIndex === targetCount - 1}
          onPress={handleMoveDown}
          testID={`provider-failover-rule-${ruleIndex}-target-${targetIndex}-down`}
        >
          {t("providerFailover.rules.moveDown")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={disabled}
          onPress={handleRemove}
          testID={`provider-failover-rule-${ruleIndex}-target-${targetIndex}-remove`}
        >
          {t("providerFailover.rules.removeRule")}
        </Button>
      </View>
    </View>
  );
}

interface FallbackRuleCardProps {
  serverId: string;
  inputResetKey: string;
  rule: ProviderFailoverRuleDraft;
  ruleIndex: number;
  ruleCount: number;
  disabled: boolean;
  ruleError: RuleValidationError | undefined;
  providerOptions: SelectFieldOption<string>[];
  profileOptions: SelectFieldOption<string>[];
  snapshotEntries: SnapshotEntries;
  defaultProfileId: string;
  defaultProviderId: string;
  isSnapshotLoading: boolean;
  isSnapshotRefreshing: boolean;
  onRefetchProvider: (provider?: string) => void;
  onRetryProvider: (provider: AgentProvider) => void;
  updateDraft: DraftUpdater;
}

function FallbackRuleCard({
  serverId,
  inputResetKey,
  rule,
  ruleIndex,
  ruleCount,
  disabled,
  ruleError,
  providerOptions,
  profileOptions,
  snapshotEntries,
  defaultProfileId,
  defaultProviderId,
  isSnapshotLoading,
  isSnapshotRefreshing,
  onRefetchProvider,
  onRetryProvider,
  updateDraft,
}: FallbackRuleCardProps) {
  const { t } = useTranslation();

  const selectedSourceDisplay = useMemo(() => {
    const match = providerOptions.find((option) => option.value === rule.sourceProvider);
    return match ? { label: match.label } : null;
  }, [providerOptions, rule.sourceProvider]);

  const handleToggleEnabled = useCallback(
    (next: boolean) => updateDraft((prev) => updateFailoverRule(prev, rule.id, { enabled: next })),
    [rule.id, updateDraft],
  );
  const handleMoveUp = useCallback(
    () => updateDraft((prev) => moveFailoverRule(prev, rule.id, "up")),
    [rule.id, updateDraft],
  );
  const handleMoveDown = useCallback(
    () => updateDraft((prev) => moveFailoverRule(prev, rule.id, "down")),
    [rule.id, updateDraft],
  );
  const handleRemove = useCallback(
    () => updateDraft((prev) => removeFailoverRule(prev, rule.id)),
    [rule.id, updateDraft],
  );
  const handleSourceProvider = useCallback(
    (nextProvider: string) =>
      updateDraft((prev) => updateFailoverRule(prev, rule.id, { sourceProvider: nextProvider })),
    [rule.id, updateDraft],
  );
  const handleSourceModel = useCallback(
    (nextModel: string) =>
      updateDraft((prev) => updateFailoverRule(prev, rule.id, { sourceModel: nextModel })),
    [rule.id, updateDraft],
  );
  const handleSourceTier = useCallback(
    (nextTier: string) =>
      updateDraft((prev) => updateFailoverRule(prev, rule.id, { sourceServiceTier: nextTier })),
    [rule.id, updateDraft],
  );
  const handleAddProfileTarget = useCallback(
    () =>
      updateDraft((prev) =>
        addFailoverTarget(prev, rule.id, { kind: "profile", profileId: defaultProfileId }),
      ),
    [defaultProfileId, rule.id, updateDraft],
  );
  const handleAddModelTarget = useCallback(
    () =>
      updateDraft((prev) =>
        addFailoverTarget(prev, rule.id, {
          kind: "model",
          provider: defaultProviderId,
          model: "",
        }),
      ),
    [defaultProviderId, rule.id, updateDraft],
  );

  return (
    <View
      style={[styles.ruleCard, ruleIndex > 0 && settingsStyles.rowBorder]}
      testID={`provider-failover-rule-${ruleIndex}`}
    >
      <View style={styles.ruleHeader}>
        <View style={styles.ruleHeaderLeft}>
          <Switch
            value={rule.enabled}
            onValueChange={handleToggleEnabled}
            disabled={disabled}
            accessibilityLabel={t("providerFailover.rules.enabled")}
            testID={`provider-failover-rule-enabled-${ruleIndex}`}
          />
          <Text style={settingsStyles.rowTitle}>
            {rule.sourceProvider || t("providerFailover.rules.sourceProvider")}
            {rule.sourceModel ? ` · ${rule.sourceModel}` : ""}
          </Text>
        </View>
        <View style={styles.inlineActions}>
          <Button
            variant="outline"
            size="sm"
            disabled={disabled || ruleIndex === 0}
            onPress={handleMoveUp}
            testID={`provider-failover-rule-up-${ruleIndex}`}
          >
            {t("providerFailover.rules.moveUp")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={disabled || ruleIndex === ruleCount - 1}
            onPress={handleMoveDown}
            testID={`provider-failover-rule-down-${ruleIndex}`}
          >
            {t("providerFailover.rules.moveDown")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onPress={handleRemove}
            testID={`provider-failover-rule-remove-${ruleIndex}`}
          >
            {t("providerFailover.rules.removeRule")}
          </Button>
        </View>
      </View>

      {ruleError?.duplicateId ? (
        <Text style={settingsStyles.rowError}>
          {t("providerFailover.validation.duplicateRuleId")}
        </Text>
      ) : null}

      <View style={styles.ruleSourceGrid}>
        <View style={styles.thresholdCell}>
          <SelectField
            label={t("providerFailover.rules.sourceProvider")}
            value={rule.sourceProvider || null}
            selectedDisplay={selectedSourceDisplay}
            options={providerOptions}
            onChange={handleSourceProvider}
            disabled={disabled}
            placeholder={t("providerFailover.rules.sourceProviderPlaceholder")}
            emptyText={t("providerFailover.rules.sourceProviderEmpty")}
            error={
              ruleError?.sourceProvider
                ? t("providerFailover.validation.sourceProviderRequired")
                : null
            }
            triggerTestID={`provider-failover-rule-provider-${ruleIndex}`}
          />
        </View>
        <View style={styles.thresholdCell}>
          <Field label={t("providerFailover.rules.sourceModel")}>
            <FormTextInput
              initialValue={rule.sourceModel}
              resetKey={inputResetKey}
              editable={!disabled}
              placeholder={t("providerFailover.rules.sourceModelPlaceholder")}
              onChangeText={handleSourceModel}
              testID={`provider-failover-rule-model-${ruleIndex}`}
            />
          </Field>
        </View>
        <View style={styles.thresholdCell}>
          <Field label={t("providerFailover.rules.sourceServiceTier")}>
            <FormTextInput
              initialValue={rule.sourceServiceTier}
              resetKey={inputResetKey}
              editable={!disabled}
              placeholder={t("providerFailover.rules.sourceServiceTierPlaceholder")}
              onChangeText={handleSourceTier}
              testID={`provider-failover-rule-tier-${ruleIndex}`}
            />
          </Field>
        </View>
      </View>

      <View style={styles.targetsSection}>
        <Text style={styles.subLabel}>{t("providerFailover.rules.targetsTitle")}</Text>
        {ruleError?.targets ? (
          <Text style={settingsStyles.rowError}>
            {ruleError.targets === "targetsRequired"
              ? t("providerFailover.validation.targetsRequired")
              : t("providerFailover.validation.targetInvalid")}
          </Text>
        ) : null}

        {rule.targets.map((target, targetIndex) => (
          <FallbackTargetRow
            key={target.key}
            serverId={serverId}
            ruleId={rule.id}
            ruleIndex={ruleIndex}
            target={target}
            targetIndex={targetIndex}
            targetCount={rule.targets.length}
            disabled={disabled}
            profileOptions={profileOptions}
            snapshotEntries={snapshotEntries}
            isSnapshotLoading={isSnapshotLoading}
            isSnapshotRefreshing={isSnapshotRefreshing}
            onRefetchProvider={onRefetchProvider}
            onRetryProvider={onRetryProvider}
            updateDraft={updateDraft}
          />
        ))}

        <View style={styles.inlineActions}>
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onPress={handleAddProfileTarget}
            testID={`provider-failover-rule-${ruleIndex}-add-profile-target`}
          >
            {t("providerFailover.rules.addProfileTarget")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onPress={handleAddModelTarget}
            testID={`provider-failover-rule-${ruleIndex}-add-model-target`}
          >
            {t("providerFailover.rules.addModelTarget")}
          </Button>
        </View>
      </View>
    </View>
  );
}

interface CircuitEntryRowProps {
  entry: ProviderFailoverCircuitEntry;
  profiles: readonly AgentProfile[] | null;
  providerLabels: readonly ProviderLabelLookup[];
  disabled: boolean;
  onResetEntry: (entry: ProviderFailoverCircuitEntry) => void;
}

function CircuitEntryRow({
  entry,
  profiles,
  providerLabels,
  disabled,
  onResetEntry,
}: CircuitEntryRowProps) {
  const { t } = useTranslation();
  const activeTargetLabel = formatFailoverTargetLabel(entry.activeTarget, profiles, providerLabels);
  const handleReset = useCallback(() => onResetEntry(entry), [entry, onResetEntry]);

  return (
    <View
      style={[settingsStyles.row, settingsStyles.rowBorder]}
      testID={`provider-failover-circuit-${entry.key}`}
    >
      <View style={settingsStyles.rowContent}>
        <View style={styles.circuitTitleRow}>
          <Text style={settingsStyles.rowTitle}>{formatCircuitSource(entry)}</Text>
          <StatusBadge
            label={
              entry.scope === "provider"
                ? t("providerFailover.status.scopeProvider")
                : t("providerFailover.status.scopeRoute")
            }
            variant="muted"
            size="xs"
          />
          <StatusBadge
            label={t(`providerFailover.status.states.${entry.state}`)}
            variant={circuitBadgeVariant(entry.state)}
            size="xs"
          />
        </View>
        <Text style={settingsStyles.rowHint}>
          {t("providerFailover.status.scoreSummary", {
            score: entry.score,
            threshold: entry.threshold,
            events: entry.eventCount,
          })}
          {typeof entry.reconnectCount === "number"
            ? ` · ${t("providerFailover.status.reconnectsSummary", {
                count: entry.reconnectCount,
              })}`
            : ""}
        </Text>
        {activeTargetLabel ? (
          <Text style={settingsStyles.rowHint}>
            {t("providerFailover.status.activeTarget", {
              target: activeTargetLabel,
            })}
          </Text>
        ) : null}
        {entry.cooldownUntil ? (
          <Text style={settingsStyles.rowHint}>
            {t("providerFailover.status.cooldownUntil", {
              time: entry.cooldownUntil,
            })}
          </Text>
        ) : null}
      </View>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        onPress={handleReset}
        testID={`provider-failover-reset-${entry.key}`}
      >
        {t("providerFailover.status.resetEntry")}
      </Button>
    </View>
  );
}

interface FailoverStatusSectionProps {
  rollingWindowMinutes: number;
  circuits: readonly ProviderFailoverCircuitEntry[];
  profiles: readonly AgentProfile[] | null;
  providerLabels: readonly ProviderLabelLookup[];
  statusError: Error | null;
  canManageDaemon: boolean;
  isMutating: boolean;
  onResetAll: () => void;
  onResetEntry: (entry: ProviderFailoverCircuitEntry) => void;
}

function FailoverStatusSection({
  rollingWindowMinutes,
  circuits,
  profiles,
  providerLabels,
  statusError,
  canManageDaemon,
  isMutating,
  onResetAll,
  onResetEntry,
}: FailoverStatusSectionProps) {
  const { t } = useTranslation();
  const resetDisabled = !canManageDaemon || isMutating;

  let statusBody: React.ReactNode;
  if (statusError) {
    statusBody = (
      <View style={[styles.stackedRow, settingsStyles.rowBorder]}>
        <Alert
          variant="error"
          title={t("providerFailover.statusLoadError")}
          description={statusError.message}
          testID="provider-failover-status-error"
        />
      </View>
    );
  } else if (circuits.length === 0) {
    statusBody = (
      <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
        <Text style={settingsStyles.rowHint}>{t("providerFailover.status.empty")}</Text>
      </View>
    );
  } else {
    statusBody = circuits.map((entry) => (
      <CircuitEntryRow
        key={entry.key}
        entry={entry}
        profiles={profiles}
        providerLabels={providerLabels}
        disabled={resetDisabled}
        onResetEntry={onResetEntry}
      />
    ));
  }

  return (
    <SettingsSection
      title={t("providerFailover.status.title")}
      info={t("providerFailover.status.windowSummary", {
        minutes: rollingWindowMinutes,
      })}
      testID="provider-failover-status-section"
    >
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>
              {t("providerFailover.status.windowSummary", {
                minutes: rollingWindowMinutes,
              })}
            </Text>
          </View>
          <Button
            variant="outline"
            size="sm"
            disabled={resetDisabled || circuits.length === 0}
            onPress={onResetAll}
            testID="provider-failover-reset-all"
          >
            {t("providerFailover.status.resetAll")}
          </Button>
        </View>

        {statusBody}
      </View>
    </SettingsSection>
  );
}

function buildSelectedManualTarget(input: {
  kind: TargetKind;
  profileId: string;
  provider: string;
  model: string;
}): ProviderFailoverTarget | null {
  if (input.kind === "profile") {
    const id = input.profileId.trim();
    return id ? { kind: "profile", profileId: id } : null;
  }
  const provider = input.provider.trim();
  if (!provider) return null;
  const model = input.model.trim();
  return { kind: "model", provider, ...(model ? { model } : {}) };
}

function useManualOverrideDraft(
  serverId: string,
  liveManualOverride: ProviderFailoverManualOverrideStatus | null,
  profiles: readonly AgentProfile[] | null,
) {
  const [targetKind, setTargetKind] = useState<TargetKind>("profile");
  const [profileId, setProfileId] = useState<string>("");
  const [provider, setProvider] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [scope, setScope] =
    useState<ProviderFailoverManualOverrideScope>("main_control_dispatches");
  const [touched, setTouched] = useState(false);

  // Fully clear manual picker state when switching hosts so no stale host target leaks.
  useEffect(() => {
    setTargetKind("profile");
    setProfileId("");
    setProvider("");
    setModel("");
    setScope("main_control_dispatches");
    setTouched(false);
  }, [serverId]);

  useEffect(() => {
    if (!liveManualOverride || touched) return;
    setScope(liveManualOverride.scope);
    if (liveManualOverride.target?.kind === "profile") {
      setTargetKind("profile");
      setProfileId(liveManualOverride.target.profileId);
      setProvider("");
      setModel("");
      return;
    }
    if (liveManualOverride.target?.kind === "model") {
      setTargetKind("model");
      setProfileId("");
      setProvider(liveManualOverride.target.provider);
      setModel(liveManualOverride.target.model ?? "");
      return;
    }
    setProfileId("");
    setProvider("");
    setModel("");
    if (profiles !== null && profiles.length === 0) {
      setTargetKind("model");
    } else if (profiles !== null && profiles.length > 0) {
      setTargetKind("profile");
    }
  }, [liveManualOverride, profiles, touched]);

  return {
    targetKind,
    profileId,
    provider,
    model,
    scope,
    setTargetKind,
    setProfileId,
    setProvider,
    setModel,
    setScope,
    setTouched,
  };
}

function FailoverRulesSection({
  serverId,
  formResetKey,
  rules,
  disabled,
  ruleErrors,
  providerOptions,
  profileOptions,
  snapshotEntries,
  defaultProfileId,
  defaultProviderId,
  isSnapshotLoading,
  isSnapshotRefreshing,
  onRefetchProvider,
  onRetryProvider,
  updateDraft,
  onAddRule,
}: {
  serverId: string;
  formResetKey: number;
  rules: readonly ProviderFailoverRuleDraft[];
  disabled: boolean;
  ruleErrors: Record<string, RuleValidationError>;
  providerOptions: SelectFieldOption<string>[];
  profileOptions: SelectFieldOption<string>[];
  snapshotEntries: SnapshotEntries;
  defaultProfileId: string;
  defaultProviderId: string;
  isSnapshotLoading: boolean;
  isSnapshotRefreshing: boolean;
  onRefetchProvider: (provider?: string) => void;
  onRetryProvider: (provider: AgentProvider) => void;
  updateDraft: DraftUpdater;
  onAddRule: () => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection
      title={t("providerFailover.rules.title")}
      info={t("providerFailover.rules.description")}
      testID="provider-failover-rules-section"
    >
      <View style={settingsStyles.card}>
        {rules.length === 0 ? (
          <View style={settingsStyles.row}>
            <Text style={settingsStyles.rowHint}>{t("providerFailover.rules.empty")}</Text>
          </View>
        ) : (
          rules.map((rule, ruleIndex) => (
            <FallbackRuleCard
              key={rule.id}
              serverId={serverId}
              inputResetKey={`${serverId}:${formResetKey}:${rule.id}`}
              rule={rule}
              ruleIndex={ruleIndex}
              ruleCount={rules.length}
              disabled={disabled}
              ruleError={ruleErrors[rule.id]}
              providerOptions={providerOptions}
              profileOptions={profileOptions}
              snapshotEntries={snapshotEntries}
              defaultProfileId={defaultProfileId}
              defaultProviderId={defaultProviderId}
              isSnapshotLoading={isSnapshotLoading}
              isSnapshotRefreshing={isSnapshotRefreshing}
              onRefetchProvider={onRefetchProvider}
              onRetryProvider={onRetryProvider}
              updateDraft={updateDraft}
            />
          ))
        )}

        <View style={[styles.actionsRow, settingsStyles.rowBorder]}>
          <Button
            variant="outline"
            disabled={disabled}
            onPress={onAddRule}
            testID="provider-failover-add-rule"
          >
            {t("providerFailover.rules.addRule")}
          </Button>
        </View>
      </View>
    </SettingsSection>
  );
}

function FailoverSaveBar({
  saveError,
  saveMessage,
  isSaving,
  disabled,
  canSave,
  onRestoreDefaults,
  onSave,
}: {
  saveError: string | null;
  saveMessage: string | null;
  isSaving: boolean;
  disabled: boolean;
  canSave: boolean;
  onRestoreDefaults: () => void;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.saveBar}>
      <View style={styles.saveBarMeta}>
        {saveError ? (
          <Text style={settingsStyles.rowError} testID="provider-failover-save-error">
            {saveError}
          </Text>
        ) : null}
        {!saveError && saveMessage ? (
          <Text style={settingsStyles.rowHint} testID="provider-failover-save-success">
            {saveMessage}
          </Text>
        ) : null}
      </View>
      <View style={styles.inlineActions}>
        <Button
          variant="outline"
          onPress={onRestoreDefaults}
          disabled={disabled || isSaving}
          testID="provider-failover-restore-defaults"
        >
          {t("providerFailover.restoreDefaults")}
        </Button>
        <Button
          variant="default"
          onPress={onSave}
          disabled={disabled || isSaving || !canSave}
          testID="provider-failover-save"
        >
          {isSaving ? t("providerFailover.saving") : t("providerFailover.save")}
        </Button>
      </View>
    </View>
  );
}

function resolveFailoverPageGate(
  failoverStatus: ReturnType<typeof useProviderFailoverStatus>,
  t: ReturnType<typeof useTranslation>["t"],
): { message: string; testID: string } | null {
  if (!failoverStatus.isConnected || !failoverStatus.serverInfoReady) {
    return { message: t("providerFailover.offline"), testID: "provider-failover-offline" };
  }
  if (!failoverStatus.supported) {
    return { message: t("providerFailover.unsupported"), testID: "provider-failover-unsupported" };
  }
  if (!failoverStatus.canReadDaemon) {
    return {
      message: t("providerFailover.permissionDenied"),
      testID: "provider-failover-permission-denied",
    };
  }
  return null;
}

function FailoverGateCard({ message, testID }: { message: string; testID: string }) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t("providerFailover.title")} testID={testID}>
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row}>
          <Text style={settingsStyles.rowHint}>{message}</Text>
        </View>
      </View>
    </SettingsSection>
  );
}

function buildProfileSelectOptions(
  profiles: readonly AgentProfile[] | null,
): SelectFieldOption<string>[] {
  return (profiles ?? []).map((profile) => ({
    id: profile.id,
    value: profile.id,
    label: profile.name,
    description: [profile.provider, profile.model].filter(Boolean).join(" · ") || undefined,
  }));
}

function buildProviderSelectOptions(entries: SnapshotEntries): SelectFieldOption<string>[] {
  return (entries ?? []).map((entry) => ({
    id: entry.provider,
    value: entry.provider,
    label: entry.label ?? entry.provider,
  }));
}

function resolveRollingWindowMinutes(windowMs: number | undefined, draftMinutes: string): number {
  if (typeof windowMs === "number") {
    return Math.max(1, Math.round(windowMs / 60_000));
  }
  return Number.parseInt(draftMinutes, 10) || 60;
}

function FailoverPageBanners({
  readOnly,
  actionError,
}: {
  readOnly: boolean;
  actionError: string | null;
}) {
  const { t } = useTranslation();
  return (
    <>
      {readOnly ? (
        <View style={styles.banner}>
          <Alert
            variant="info"
            title={t("providerFailover.readOnlyHint")}
            testID="provider-failover-readonly-banner"
          />
        </View>
      ) : null}
      {actionError ? (
        <View style={styles.banner}>
          <Alert
            variant="error"
            title={t("providerFailover.actionError")}
            description={actionError}
            testID="provider-failover-action-error"
          />
        </View>
      ) : null}
    </>
  );
}

function readQueryErrorMessage(error: unknown): string | undefined {
  if (!error) return undefined;
  return error instanceof Error ? error.message : String(error);
}

interface AutomaticFailoverConfigAreaProps {
  serverId: string;
  ownedDraft: ProviderFailoverFormDraft | null;
  hasConfig: boolean;
  isConfigLoading: boolean;
  configError: unknown;
  formResetKey: number;
  readOnly: boolean;
  validation: ReturnType<typeof validateProviderFailoverDraft> | null;
  providerOptions: SelectFieldOption<string>[];
  profileOptions: SelectFieldOption<string>[];
  snapshotEntries: SnapshotEntries;
  defaultProfileId: string;
  defaultProviderId: string;
  isSnapshotLoading: boolean;
  isSnapshotRefreshing: boolean;
  saveError: string | null;
  saveMessage: string | null;
  isSaving: boolean;
  onToggleEnabled: (next: boolean) => void;
  onToggleApplyToIdle: (next: boolean) => void;
  onChangeThreshold: (key: ThresholdFieldKey, value: string) => void;
  onRefetchProvider: (provider?: string) => void;
  onRetryProvider: (provider: AgentProvider) => void;
  updateDraft: DraftUpdater;
  onAddRule: () => void;
  onRestoreDefaults: () => void;
  onSave: () => void;
}

function AutomaticFailoverConfigArea({
  serverId,
  ownedDraft,
  hasConfig,
  isConfigLoading,
  configError,
  formResetKey,
  readOnly,
  validation,
  providerOptions,
  profileOptions,
  snapshotEntries,
  defaultProfileId,
  defaultProviderId,
  isSnapshotLoading,
  isSnapshotRefreshing,
  saveError,
  saveMessage,
  isSaving,
  onToggleEnabled,
  onToggleApplyToIdle,
  onChangeThreshold,
  onRefetchProvider,
  onRetryProvider,
  updateDraft,
  onAddRule,
  onRestoreDefaults,
  onSave,
}: AutomaticFailoverConfigAreaProps) {
  const { t } = useTranslation();

  if (!hasConfig || !ownedDraft || !validation) {
    if (isConfigLoading) {
      return (
        <View style={styles.loading} testID="provider-failover-config-loading">
          <LoadingSpinner size="large" color={styles.spinnerColor.color} />
        </View>
      );
    }
    return (
      <View style={styles.banner}>
        <Alert
          variant="error"
          title={t("providerFailover.configLoadError")}
          description={readQueryErrorMessage(configError)}
          testID="provider-failover-config-error"
        />
      </View>
    );
  }

  return (
    <>
      <AutoThresholdsSection
        draft={ownedDraft}
        resetKey={`${serverId}:${formResetKey}`}
        disabled={readOnly}
        fieldErrors={validation.errors.fields}
        onToggleEnabled={onToggleEnabled}
        onToggleApplyToIdle={onToggleApplyToIdle}
        onChangeThreshold={onChangeThreshold}
      />

      <FailoverRulesSection
        serverId={serverId}
        formResetKey={formResetKey}
        rules={ownedDraft.rules}
        disabled={readOnly}
        ruleErrors={validation.errors.rules}
        providerOptions={providerOptions}
        profileOptions={profileOptions}
        snapshotEntries={snapshotEntries}
        defaultProfileId={defaultProfileId}
        defaultProviderId={defaultProviderId}
        isSnapshotLoading={isSnapshotLoading}
        isSnapshotRefreshing={isSnapshotRefreshing}
        onRefetchProvider={onRefetchProvider}
        onRetryProvider={onRetryProvider}
        updateDraft={updateDraft}
        onAddRule={onAddRule}
      />

      <FailoverSaveBar
        saveError={saveError}
        saveMessage={saveMessage}
        isSaving={isSaving}
        disabled={readOnly}
        canSave={validation.valid}
        onRestoreDefaults={onRestoreDefaults}
        onSave={onSave}
      />
    </>
  );
}

function useFailoverAutoDraft({
  serverId,
  config,
  canManageDaemon,
  defaultProviderId,
  patchConfig,
  refetchStatus,
  t,
}: {
  serverId: string;
  config: ReturnType<typeof useDaemonConfig>["config"];
  canManageDaemon: boolean;
  defaultProviderId: string;
  patchConfig: ReturnType<typeof useDaemonConfig>["patchConfig"];
  refetchStatus: () => Promise<unknown>;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  const [draftState, setDraftState] = useState<{
    serverId: string;
    draft: ProviderFailoverFormDraft;
  } | null>(() =>
    config ? { serverId, draft: createProviderFailoverDraft(config.failover) } : null,
  );
  const [formResetKey, setFormResetKey] = useState(0);
  const hasUnsavedEditsRef = useRef(false);
  const lastSyncedConfigRef = useRef(config);
  const [isSaving, setIsSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!config) {
      lastSyncedConfigRef.current = null;
      hasUnsavedEditsRef.current = false;
      setDraftState(null);
      return;
    }
    if (config === lastSyncedConfigRef.current) {
      return;
    }
    if (hasUnsavedEditsRef.current) {
      return;
    }
    lastSyncedConfigRef.current = config;
    setDraftState({ serverId, draft: createProviderFailoverDraft(config.failover) });
    setFormResetKey((prev) => prev + 1);
  }, [config, serverId]);

  const ownedDraft = config && draftState?.serverId === serverId ? draftState.draft : null;
  const validation = useMemo(
    () => (ownedDraft ? validateProviderFailoverDraft(ownedDraft) : null),
    [ownedDraft],
  );

  const updateDraft = useCallback<DraftUpdater>(
    (updater) => {
      setDraftState((prev) => {
        if (!prev || prev.serverId !== serverId) {
          return prev;
        }
        return { serverId, draft: updater(prev.draft) };
      });
      hasUnsavedEditsRef.current = true;
      setSaveMessage(null);
      setSaveError(null);
    },
    [serverId],
  );

  const handleToggleEnabled = useCallback(
    (next: boolean) => updateDraft((prev) => ({ ...prev, enabled: next })),
    [updateDraft],
  );

  const handleToggleApplyToIdle = useCallback(
    (next: boolean) => updateDraft((prev) => ({ ...prev, applyToIdleSessions: next })),
    [updateDraft],
  );

  const handleThresholdChange = useCallback(
    (key: ThresholdFieldKey, value: string) => {
      updateDraft((prev) => ({ ...prev, [key]: value }));
    },
    [updateDraft],
  );

  const handleRestoreDefaults = useCallback(() => {
    updateDraft((prev) => restoreProviderFailoverDefaults(prev));
    setFormResetKey((prev) => prev + 1);
  }, [updateDraft]);

  const handleAddRule = useCallback(() => {
    updateDraft((prev) => addFailoverRule(prev, { sourceProvider: defaultProviderId }));
  }, [defaultProviderId, updateDraft]);

  const handleSave = useCallback(async () => {
    if (!canManageDaemon || !config || !ownedDraft) return;
    const result = validateProviderFailoverDraft(ownedDraft);
    if (!result.valid) return;
    setIsSaving(true);
    setSaveError(null);
    setSaveMessage(null);
    try {
      await patchConfig(buildProviderFailoverConfigPatch(result.value));
      hasUnsavedEditsRef.current = false;
      setSaveMessage(t("providerFailover.saved"));
      void refetchStatus();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsSaving(false);
    }
  }, [canManageDaemon, config, ownedDraft, patchConfig, refetchStatus, t]);

  const handleSavePress = useCallback(() => {
    void handleSave();
  }, [handleSave]);

  return {
    ownedDraft,
    formResetKey,
    validation,
    isSaving,
    saveMessage,
    saveError,
    updateDraft,
    handleToggleEnabled,
    handleToggleApplyToIdle,
    handleThresholdChange,
    handleRestoreDefaults,
    handleAddRule,
    handleSavePress,
  };
}

function useFailoverActions({
  failoverStatus,
  manual,
  t,
}: {
  failoverStatus: ReturnType<typeof useProviderFailoverStatus>;
  manual: ReturnType<typeof useManualOverrideDraft>;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  const [actionError, setActionError] = useState<string | null>(null);

  const handleManualTargetKind = useCallback(
    (next: TargetKind) => {
      manual.setTargetKind(next);
      manual.setTouched(true);
      setActionError(null);
    },
    [manual],
  );

  const handleManualProfileId = useCallback(
    (nextId: string) => {
      manual.setProfileId(nextId);
      manual.setTouched(true);
      setActionError(null);
    },
    [manual],
  );

  const handleManualModel = useCallback(
    (provider: AgentProvider, model: string) => {
      manual.setProvider(provider);
      manual.setModel(model);
      manual.setTouched(true);
      setActionError(null);
    },
    [manual],
  );

  const handleManualScope = useCallback(
    (next: ProviderFailoverManualOverrideScope) => {
      manual.setScope(next);
      manual.setTouched(true);
    },
    [manual],
  );

  const runAction = useCallback(async (action: () => Promise<unknown>, onSuccess?: () => void) => {
    setActionError(null);
    try {
      await action();
      onSuccess?.();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const handleApplyManualOverride = useCallback(() => {
    if (!failoverStatus.canManageDaemon) return;
    const target = buildSelectedManualTarget({
      kind: manual.targetKind,
      profileId: manual.profileId,
      provider: manual.provider,
      model: manual.model,
    });
    if (!target) {
      setActionError(t("providerFailover.manualOverride.targetRequired"));
      return;
    }
    void runAction(
      () => failoverStatus.setManualOverride({ enabled: true, scope: manual.scope, target }),
      () => manual.setTouched(false),
    );
  }, [failoverStatus, manual, runAction, t]);

  const handleCancelManualOverride = useCallback(() => {
    if (!failoverStatus.canManageDaemon) return;
    void runAction(
      () => failoverStatus.clearManualOverride(),
      () => manual.setTouched(false),
    );
  }, [failoverStatus, manual, runAction]);

  const handleResetAllCircuits = useCallback(() => {
    if (!failoverStatus.canManageDaemon) return;
    void runAction(() => failoverStatus.resetCircuit({ scope: "all", clearManualOverride: false }));
  }, [failoverStatus, runAction]);

  const handleResetCircuitEntry = useCallback(
    (entry: ProviderFailoverCircuitEntry) => {
      if (!failoverStatus.canManageDaemon) return;
      void runAction(() =>
        failoverStatus.resetCircuit({
          scope: entry.scope,
          key: entry.key,
          clearManualOverride: false,
        }),
      );
    },
    [failoverStatus, runAction],
  );

  return {
    actionError,
    handleManualTargetKind,
    handleManualProfileId,
    handleManualModel,
    handleManualScope,
    handleApplyManualOverride,
    handleCancelManualOverride,
    handleResetAllCircuits,
    handleResetCircuitEntry,
  };
}

export function HostProviderFailoverPage({ serverId }: { serverId: string }) {
  return <HostProviderFailoverPageContent key={serverId} serverId={serverId} />;
}

function resolveActiveFailoverServerId(
  failoverStatus: Pick<
    ReturnType<typeof useProviderFailoverStatus>,
    "isConnected" | "serverInfoReady" | "supported" | "canReadDaemon"
  >,
  serverId: string,
): string | null {
  if (
    failoverStatus.isConnected &&
    failoverStatus.serverInfoReady &&
    failoverStatus.supported &&
    failoverStatus.canReadDaemon
  ) {
    return serverId;
  }
  return null;
}

function readDaemonConfigError(
  queryClient: ReturnType<typeof useQueryClient>,
  activeServerId: string | null,
): unknown {
  if (!activeServerId) return null;
  return queryClient.getQueryState(daemonConfigQueryKey(activeServerId))?.error ?? null;
}

function HostProviderFailoverPageContent({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const failoverStatus = useProviderFailoverStatus(serverId);
  const activeServerId = resolveActiveFailoverServerId(failoverStatus, serverId);
  const { config, isLoading: isConfigLoading, patchConfig } = useDaemonConfig(activeServerId);
  const { profiles } = useAgentProfiles(activeServerId);
  const snapshot = useProvidersSnapshot(activeServerId);

  const liveManualOverride = failoverStatus.status?.manualOverride ?? null;
  const manual = useManualOverrideDraft(serverId, liveManualOverride, profiles);
  const defaultProviderId = snapshot.entries?.[0]?.provider ?? "";
  const defaultProfileId = profiles?.[0]?.id ?? "";

  const autoDraft = useFailoverAutoDraft({
    serverId,
    config,
    canManageDaemon: failoverStatus.canManageDaemon,
    defaultProviderId,
    patchConfig,
    refetchStatus: failoverStatus.refetch,
    t,
  });

  const actions = useFailoverActions({ failoverStatus, manual, t });
  const selectedManualProvider = manual.provider || null;

  const selectorProviders = useMemo(
    () =>
      buildSelectableProviderSelectorProviders(snapshot.entries, {
        selectedProvider: selectedManualProvider,
      }),
    [selectedManualProvider, snapshot.entries],
  );

  const profileOptions = useMemo(() => buildProfileSelectOptions(profiles), [profiles]);
  const providerOptions = useMemo(
    () => buildProviderSelectOptions(snapshot.entries),
    [snapshot.entries],
  );
  const providerLabels = useMemo(() => mapProviderLabels(snapshot.entries), [snapshot.entries]);

  const handleManualSelectorOpen = useCallback(() => {
    snapshot.refetchIfStale(selectedManualProvider ?? undefined);
  }, [selectedManualProvider, snapshot]);

  const handleRefetchProvider = useCallback(
    (provider?: string) => {
      snapshot.refetchIfStale(provider);
    },
    [snapshot],
  );

  const handleRetryProvider = useCallback(
    (provider: AgentProvider) => snapshot.refresh([provider]),
    [snapshot],
  );

  const gate = resolveFailoverPageGate(failoverStatus, t);
  if (gate) {
    return <FailoverGateCard message={gate.message} testID={gate.testID} />;
  }

  const configError = readDaemonConfigError(queryClient, activeServerId);
  const circuits = failoverStatus.status?.circuits ?? [];
  const rollingWindowMinutes = resolveRollingWindowMinutes(
    failoverStatus.status?.windowMs,
    autoDraft.ownedDraft?.windowMinutes ?? "60",
  );
  const isSnapshotLoading = snapshot.isLoading || snapshot.isFetching;
  const readOnly = !failoverStatus.canManageDaemon;

  return (
    <View testID="provider-failover-settings">
      <FailoverPageBanners readOnly={readOnly} actionError={actions.actionError} />

      <ManualOverrideSection
        serverId={serverId}
        liveManualOverride={liveManualOverride}
        profiles={profiles}
        profileOptions={profileOptions}
        selectorProviders={selectorProviders}
        providerLabels={providerLabels}
        isSnapshotLoading={isSnapshotLoading}
        isSnapshotRefreshing={snapshot.isRefreshing}
        isMutating={failoverStatus.isMutating}
        canManageDaemon={failoverStatus.canManageDaemon}
        manualTargetKind={manual.targetKind}
        manualProfileId={manual.profileId}
        manualProvider={manual.provider}
        manualModel={manual.model}
        manualScope={manual.scope}
        onChangeTargetKind={actions.handleManualTargetKind}
        onChangeProfileId={actions.handleManualProfileId}
        onChangeModel={actions.handleManualModel}
        onChangeScope={actions.handleManualScope}
        onSelectorOpen={handleManualSelectorOpen}
        onRetryProvider={handleRetryProvider}
        onApply={actions.handleApplyManualOverride}
        onCancel={actions.handleCancelManualOverride}
      />

      <AutomaticFailoverConfigArea
        serverId={serverId}
        ownedDraft={autoDraft.ownedDraft}
        hasConfig={Boolean(config)}
        isConfigLoading={isConfigLoading}
        configError={configError}
        formResetKey={autoDraft.formResetKey}
        readOnly={readOnly}
        validation={autoDraft.validation}
        providerOptions={providerOptions}
        profileOptions={profileOptions}
        snapshotEntries={snapshot.entries}
        defaultProfileId={defaultProfileId}
        defaultProviderId={defaultProviderId}
        isSnapshotLoading={isSnapshotLoading}
        isSnapshotRefreshing={snapshot.isRefreshing}
        saveError={autoDraft.saveError}
        saveMessage={autoDraft.saveMessage}
        isSaving={autoDraft.isSaving}
        onToggleEnabled={autoDraft.handleToggleEnabled}
        onToggleApplyToIdle={autoDraft.handleToggleApplyToIdle}
        onChangeThreshold={autoDraft.handleThresholdChange}
        onRefetchProvider={handleRefetchProvider}
        onRetryProvider={handleRetryProvider}
        updateDraft={autoDraft.updateDraft}
        onAddRule={autoDraft.handleAddRule}
        onRestoreDefaults={autoDraft.handleRestoreDefaults}
        onSave={autoDraft.handleSavePress}
      />

      <FailoverStatusSection
        rollingWindowMinutes={rollingWindowMinutes}
        circuits={circuits}
        profiles={profiles}
        providerLabels={providerLabels}
        statusError={failoverStatus.error}
        canManageDaemon={failoverStatus.canManageDaemon}
        isMutating={failoverStatus.isMutating}
        onResetAll={actions.handleResetAllCircuits}
        onResetEntry={actions.handleResetCircuitEntry}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  loading: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 180,
  },
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
  banner: {
    marginBottom: theme.spacing[4],
  },
  wrappingRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
  },
  wrappingRowLabel: {
    flexShrink: 1,
    minWidth: 120,
  },
  stackedRow: {
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
    gap: theme.spacing[3],
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
  },
  thresholdsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[4],
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
  },
  thresholdCell: {
    flexGrow: 1,
    flexBasis: 240,
    minWidth: 200,
  },
  ruleCard: {
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
    gap: theme.spacing[3],
  },
  ruleHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  ruleHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 1,
  },
  ruleSourceGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[3],
  },
  targetsSection: {
    gap: theme.spacing[2],
  },
  subLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  targetRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
  targetEditor: {
    flex: 1,
    minWidth: 220,
  },
  inlineActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  saveBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[3],
    marginBottom: theme.spacing[6],
  },
  saveBarMeta: {
    flex: 1,
    minWidth: 160,
  },
  circuitTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
}));
